/**
 * Linked plasmid and primer pickers for the New notebook entry dialog.
 *
 * Each picker is an Obsidian input suggest over the vault's plasmid notes or
 * primer-library rows. The chosen item is written into the new entry as an
 * ordinary link built by Obsidian, so it follows the user's link settings.
 */
import { AbstractInputSuggest, TFile, prepareFuzzySearch, type App, type CachedMetadata } from "obsidian";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { isMap, isScalar, isSeq, parseDocument } from "../plasmid/yaml-browser";
import { loadVaultPlasmids } from "../vault-utils";
import { isDefaultScopePath } from "../vault-scope";
import { entryPropertyTargets, isProjectFrontmatter, isAlignmentResult } from "./notebook-entry-membership";
export { isProjectFrontmatter, isAlignmentResult, isNotebookEntryFrontmatter, isProjectEntryFrontmatter, entryPropertyTargets } from "./notebook-entry-membership";
import { entryScope } from "./notebook-entry-scope";
export { entryScope, entryTemplatesFolder } from "./notebook-entry-scope";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { primerAtxHeadingText, primerLinkHeading } from "../plasmid/primer-library";
import { buildMolBioIdCounts } from "../notebook-review";
import { noteReferencePath } from "../note-references";
import { classifyNotebookKind } from "../notebook-classify";
import { markdownBodyLines } from "../util/markdown-body-lines";
import { openEditorsDiffer } from "../util/open-note-editor";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";

export type EntryLinkKind = "plasmid" | "primer" | "material" | "figure" | "project" | "trace" | "attachment";

const TRACE_FILE_EXTENSIONS = new Set(["ab1", "abi", "scf"]);
const ORDINARY_ATTACHMENT_EXTENSIONS: Record<string, string> = {
  csv: "CSV",
  tsv: "TSV",
  txt: "Text",
  json: "JSON",
  jsonl: "JSON Lines",
  ndjson: "JSON Lines",
  xlsx: "Spreadsheet",
  xls: "Spreadsheet",
  ods: "Spreadsheet",
  pdf: "PDF",
  png: "Image",
  jpg: "Image",
  jpeg: "Image",
  tif: "Image",
  tiff: "Image",
  svg: "Image",
  webp: "Image",
  gif: "Image",
  bmp: "Image",
  fasta: "FASTA",
  fa: "FASTA",
  fna: "FASTA",
  ffn: "FASTA",
  faa: "FASTA",
  frn: "FASTA",
  seq: "Sequence",
  fas: "FASTA",
  gb: "GenBank",
  gbk: "GenBank",
  genbank: "GenBank",
  gbff: "GenBank",
  dna: "SnapGene",
  aln: "Alignment",
  sto: "Alignment",
  stockholm: "Alignment",
  nwk: "Tree",
  newick: "Tree",
  tree: "Tree",
  pdb: "Structure",
  cif: "Structure",
  mmcif: "Structure",
  ipynb: "Notebook",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
  html: "HTML",
  htm: "HTML",
  docx: "Document",
  doc: "Document",
  rtf: "Document",
  zip: "Archive",
  tar: "Archive",
  gz: "Archive",
  parquet: "Parquet",
  h5: "HDF5",
  hdf5: "HDF5",
  bed: "BED",
  vcf: "VCF",
  gff: "GFF",
  gff3: "GFF",
  gtf: "GTF",
  fastq: "FASTQ",
  fq: "FASTQ",
};

export function entryAttachmentFormat(name: string): { kind: "trace" | "attachment"; label: string } | null {
  if (!name || name.startsWith(".") || /[\/\\\u0000-\u001f]/.test(name)) return null;
  const dot = name.lastIndexOf(".");
  if (dot < 1) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (TRACE_FILE_EXTENSIONS.has(extension)) return { kind: "trace", label: "Sanger trace" };
  return Object.prototype.hasOwnProperty.call(ORDINARY_ATTACHMENT_EXTENSIONS, extension)
    ? { kind: "attachment", label: ORDINARY_ATTACHMENT_EXTENSIONS[extension] } : null;
}

/** A saved gel image from the Digest tool. */
const GEL_IMAGE_RE = /-digest-gel(?:-\d+)?\.(?:png|svg)$/i;

/** The section of a saved MSA report that holds its interactive alignment. */
export const MSA_FIGURE_HEADING = "Interactive alignment block";

function reviewString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export interface NotebookEntryReviewFields {
  parents: string[];
  operation: string | null;
  operationStatus: string | null;
  reviewState: "open" | "reviewed" | "dismissed";
}

export function extractNotebookEntryParents(fm: Record<string, unknown> | undefined, content: string, app?: App, sourcePath = ""): string[] {
  const rawParents = fm?.["molbio-parent-notes"];
  const parents = Array.isArray(rawParents) ? rawParents : typeof rawParents === "string" ? rawParents.split(/[,;\n]+/) : [];
  const paths = new Set<string>();
  for (const parent of [fm?.source_note, ...parents]) {
    const value = reviewString(parent);
    if (value) paths.add(noteReferencePath(value, app, sourcePath).replace(/\.md$/i, ""));
  }
  for (const match of content.matchAll(/Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
    if (match[1].trim()) paths.add(noteReferencePath(match[1], app, sourcePath).replace(/\.md$/, ""));
  }
  return [...paths].sort();
}

/** Review inputs read from entries in both Notebook and the project queue. */
export function notebookEntryReviewFields(fm: Record<string, unknown> | undefined, parents: string[]): NotebookEntryReviewFields {
  const reviewState = reviewString(fm?.["molbio-review-status"]);
  return {
    parents,
    operation: reviewString(fm?.["molbio-operation"]) ?? reviewString(fm?.import_source) ?? reviewString(fm?.source),
    operationStatus: reviewString(fm?.operation_status) ?? reviewString(fm?.["molbio-operation-status"]),
    reviewState: reviewState === "reviewed" || reviewState === "dismissed" ? reviewState : "open",
  };
}

export function notebookEntryIdentity(kind: string, fm: Record<string, unknown> | null | undefined, internal: Record<string, unknown>): string | null {
  const id = reviewString(internal.molbio_id) ?? reviewString(internal["molbio-id"]);
  if (id) return id;
  if (kind === "inventory") return reviewString(fm?.id) ?? reviewString(fm?.inventoryId) ?? reviewString(fm?.uid);
  const declared = reviewString(fm?.["molbio-kind"])?.toLowerCase();
  if (declared === "inventory-operation") return reviewString(fm?.["operation-id"]);
  if (declared === "inventory-transaction") return reviewString(fm?.["transaction-id"]);
  return null;
}

export function notebookEntryReviewContext(rows: Array<{ path: string; name: string; molbioId?: string | null }>) {
  return {
    molbioIdCounts: buildMolBioIdCounts(rows),
    knownNotePaths: rows.map(({ path }) => path),
    knownNoteNames: rows.map(({ name }) => name),
  };
}

/** Whether the note represents a project people can link entries to. */
export function isLinkableProject(fm: Record<string, unknown> | null | undefined): boolean {
  return isProjectFrontmatter(fm) && !fm?.["molbio-template-label"] && !isRepairStubFrontmatter(fm);
}

export interface EntryLinkCandidate {
  kind: EntryLinkKind;
  /** Note the link points to. For a primer, its library note. */
  file: TFile;
  /** Name shown in the picker and used as the link text. */
  name: string;
  /** Second line in the picker: folder path or library and sequence. */
  detail: string;
  /** Heading inside `file` for this item, when the note has one. */
  heading?: string;
}

/** Plasmid notes, named the way the Library names them. */
export async function loadPlasmidLinkCandidates(app: App): Promise<EntryLinkCandidate[]> {
  const plasmids = await loadVaultPlasmids(app);
  const candidates: EntryLinkCandidate[] = [];
  for (const plasmid of plasmids) {
    const file = app.vault.getAbstractFileByPath(plasmid.path);
    if (!(file instanceof TFile)) continue;
    candidates.push({ kind: "plasmid", file, name: plasmid.name || file.basename, detail: file.path });
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

/** One candidate per primer row in every primer-library note (`primers:` in properties). */
export function loadPrimerLinkCandidates(app: App): EntryLinkCandidate[] {
  const candidates: EntryLinkCandidate[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    const rows = cache?.frontmatter?.primers;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const name = typeof row?.name === "string" ? row.name.trim() : "";
      if (!name) continue;
      const sequence = typeof row.sequence === "string" ? row.sequence.trim() : "";
      const targetHeading = primerLinkHeading(name);
      candidates.push({
        kind: "primer",
        file,
        name,
        detail: sequence ? `${file.basename} · ${sequence}` : file.basename,
        heading: targetHeading,
      });
    }
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

/** Stocks and library primers available to the Linked materials picker. */
export function loadMaterialLinkCandidates(app: App): EntryLinkCandidate[] {
  const stocks: EntryLinkCandidate[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (!isDefaultScopePath(file.path)) continue;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    if (fm?.["molbio-kind"] !== "inventory") continue;
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : file.basename;
    stocks.push({ kind: "material", file, name, detail: file.path });
  }
  return [...stocks, ...loadPrimerLinkCandidates(app)]
    .sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

/**
 * Figures the entry can embed: plasmid maps, saved gels and saved alignments
 * (pairwise and MSA). Each lands as `![[...]]`; a plasmid embed renders as a
 * figure, and an MSA report embeds only its interactive alignment section.
 */
export async function loadFigureCandidates(app: App): Promise<EntryLinkCandidate[]> {
  const candidates: EntryLinkCandidate[] = (await loadPlasmidLinkCandidates(app))
    .map((plasmid) => ({ ...plasmid, kind: "figure" as const, detail: `Plasmid map · ${plasmid.file.path}` }));
  for (const file of app.vault.getFiles()) {
    if (GEL_IMAGE_RE.test(file.name)) {
      candidates.push({ kind: "figure", file, name: file.basename, detail: `Gel · ${file.path}` });
      continue;
    }
    if (file.extension !== "md" || !isDefaultScopePath(file.path)) continue;
    const cache = app.metadataCache.getFileCache(file);
    if (!isAlignmentResult(cache?.frontmatter)) continue;
    const heading = cache?.headings?.find((entry) => entry.heading.trim() === MSA_FIGURE_HEADING)?.heading;
    candidates.push({ kind: "figure", file, name: file.basename, detail: `Alignment · ${file.path}`, ...(heading ? { heading } : {}) });
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

/** Project notes, named by file the way the Notebook names them. */
export function loadProjectLinkCandidates(app: App): EntryLinkCandidate[] {
  const candidates: EntryLinkCandidate[] = [];
  const inScope = entryScope(app);
  for (const file of app.vault.getMarkdownFiles()) {
    if (!inScope(file.path)) continue;
    if (!isLinkableProject(app.metadataCache.getFileCache(file)?.frontmatter)) continue;
    candidates.push({ kind: "project", file, name: file.basename, detail: file.path });
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

function fileExtensionLower(file: TFile): string {
  const explicit = file.extension?.trim().toLowerCase();
  if (explicit) return explicit;
  const dot = file.name.lastIndexOf(".");
  return dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : "";
}

function classifyAttachmentCandidate(app: App, file: TFile, excludePath?: string, inScope = entryScope(app)): EntryLinkCandidate | null {
  if (excludePath && file.path === excludePath) return null;
  if (!inScope(file.path)) return null;
  const ext = fileExtensionLower(file);
  if (ext === "md") {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    if (fm?.["molbio-template-label"] || fm?.["molbio-template-id"] || isRepairStubFrontmatter(fm)) return null;
    const classified = classifyNotebookKind({ frontmatter: fm, path: file.path });
    const researchKind = typeof fm?.["molbio-research-kind"] === "string"
      ? fm["molbio-research-kind"].trim().toLowerCase()
      : "";
    if (classified === "trace" || fm?.["molbio-kind"] === "trace" || fm?.type === "trace") {
      return { kind: "trace", file, name: file.basename, detail: `Sanger trace · ${file.path}` };
    }
    const label = isAlignmentResult(fm) || classified === "msa" ? "Alignment"
      : classified === "operation-report" || fm?.["molbio-kind"] === "operation-report" || fm?.type === "molbio-operation-report" ? "Report"
        : classified === "dataset" || researchKind === "dataset" ? "Dataset"
          : classified === "artifact" || researchKind === "artifact" ? "Artifact"
            : classified === "result" || researchKind === "result" ? "Result"
              : null;
    return label ? { kind: "attachment", file, name: file.basename, detail: `${label} · ${file.path}` } : null;
  }
  const format = entryAttachmentFormat(file.name);
  return format ? { kind: format.kind, file, name: file.name, detail: `${format.label} · ${file.path}` } : null;
}

/** Existing in-scope Sanger traces, CSV/data files and saved result notes attachable to an entry. */
export function loadAttachmentLinkCandidates(app: App, excludePath?: string): EntryLinkCandidate[] {
  const files = typeof app.vault.getFiles === "function" ? app.vault.getFiles() : (app.vault.getMarkdownFiles?.() ?? []);
  const inScope = entryScope(app, files);
  const candidates: EntryLinkCandidate[] = [];
  for (const file of files) {
    const candidate = classifyAttachmentCandidate(app, file, excludePath, inScope);
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort((a, b) => a.name.localeCompare(b.name) || a.detail.localeCompare(b.detail));
}

/** Revalidate a previously picked attachment/trace before committing to the vault. */
export function revalidateAttachmentCandidate(
  app: App,
  candidate: EntryLinkCandidate,
  snapshot: { path: string; mtime?: number; size?: number },
  excludePath?: string,
): boolean {
  if (candidate.kind !== "trace" && candidate.kind !== "attachment") return true;
  if (candidate.file.path !== snapshot.path) return false;
  if (excludePath && snapshot.path === excludePath) return false;
  const live = app.vault.getAbstractFileByPath(snapshot.path);
  if (!(live instanceof TFile) || live !== candidate.file) return false;
  if (snapshot.mtime !== candidate.file.stat?.mtime || snapshot.size !== candidate.file.stat?.size) return false;
  const classified = classifyAttachmentCandidate(app, candidate.file, excludePath);
  return classified !== null && classified.kind === candidate.kind;
}

/** POSIX-normalized relative path from an owning note's path to another vault file. */
export function relativeOwnerLinkPath(sourcePath: string, targetPath: string): string {
  const fromDir = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")).split("/").filter(Boolean) : [];
  const toParts = targetPath.split("/").filter(Boolean);
  let common = 0;
  while (common < fromDir.length && common < toParts.length - 1 && fromDir[common] === toParts[common]) {
    common += 1;
  }
  const up = fromDir.length - common;
  const rest = toParts.slice(common).join("/");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

/** A project as the `project` property records it: a wiki link Obsidian indexes. */
export function entryProjectPropertyLink(app: App, file: TFile, sourcePath: string): string {
  return `[[${app.metadataCache.fileToLinktext(file, sourcePath, true)}]]`;
}

export class PrimerLinkRollbackError extends Error {
  constructor(paths: readonly string[], cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Primer headings may still be in ${paths.map(path => `"${path}"`).join(", ")}. ${reason}`, { cause });
  }
}

/** Resolve the heading targets before writing the entry, and undo our insertions if the write fails. */
export async function ensurePrimerLinkTargets(
  app: App,
  candidates: readonly EntryLinkCandidate[],
  commit?: () => Promise<void>,
  stageUntilCommit = false,
): Promise<void> {
  const byPath = new Map<string, { file: TFile; headings: Set<string> }>();
  for (const candidate of candidates) {
    if (candidate.kind !== "primer" || !candidate.heading) continue;
    const item = byPath.get(candidate.file.path) ?? { file: candidate.file, headings: new Set<string>() };
    item.headings.add(primerLinkHeading(candidate.heading));
    byPath.set(candidate.file.path, item);
  }
  if (byPath.size === 0) {
    await commit?.();
    return;
  }
  // Serialize entry writes sharing a library, including any staged changes.
  await withVaultPathLocks(app.vault, [...byPath.keys()].map(vaultPathLockKey), async () => {
    const staged = new Map<string, { before: string; after: string }>();
    if (stageUntilCommit) {
      for (const [path, { file, headings }] of byPath) {
        const before = await app.vault.read(file);
        staged.set(path, { before, after: withPrimerTargetHeadings(app, file, path, before, headings) });
      }
      await commit?.();
    }
    const added: Array<{ file: TFile; path: string; before: string; after: string }> = [];
    try {
      for (const [path, { file, headings }] of byPath) {
        const planned = staged.get(path);
        await app.vault.process(file, (source) => {
          const next = withPrimerTargetHeadings(app, file, path, source, headings, planned);
          if (!stageUntilCommit && next !== source) added.push({ file, path, before: source, after: next });
          return next;
        });
      }
      if (!stageUntilCommit) await commit?.();
    } catch (error) {
      const remaining: string[] = [];
      for (const { file, path, before, after } of added.reverse()) {
        try {
          await app.vault.process(file, (source) => {
            if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
              throw new Error(`"${path}" moved or was replaced while adding the primer links.`);
            }
            if (source === before) return source;
            if (source !== after || openEditorsDiffer(app, file.path, source)) {
              throw new Error(`"${file.path}" changed while adding the primer links.`);
            }
            return before;
          });
        } catch {
          remaining.push(file.path);
        }
      }
      if (remaining.length) throw new PrimerLinkRollbackError(remaining, error);
      throw error;
    }
  });
}

function withPrimerTargetHeadings(
  app: App, file: TFile, path: string, source: string, headings: ReadonlySet<string>,
  planned?: { before: string; after: string },
): string {
  const current = app.vault.getAbstractFileByPath?.(path);
  if (file.path !== path || (current !== undefined && current !== file)) {
    throw new Error(`"${path}" moved or was replaced while adding the primer links.`);
  }
  if (openEditorsDiffer(app, path, source)) {
    throw new Error(`"${path}" has unsaved edits. Save the note in its editor, then try adding the primer again.`);
  }
  if (planned?.before === source) return planned.after;
  const existing = new Set(markdownBodyLines(source).flatMap((line) => {
    if (!line.active || line.contained) return [];
    const heading = line.content.match(/^ {0,3}#{1,6}[ \t]+(.*)$/)?.[1];
    return heading === undefined ? [] : [primerAtxHeadingText(heading)];
  }));
  const missing = [...headings].filter((heading) => !existing.has(heading));
  if (!missing.length) return source;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const sections = missing.map((heading) => `## ${heading}${newline}`).join(newline);
  const at = beforeUnclosedBlock(source);
  const head = source.slice(0, at);
  const hasBlankLine = /\r?\n[ \t]*\r?\n$/.test(head);
  const separator = !head || hasBlankLine ? "" : head.endsWith("\n") ? newline : newline + newline;
  return head + separator + sections + (at < source.length ? newline : "") + source.slice(at);
}

/** Fuzzy-rank candidates by name, then by detail. An empty query keeps name order. */
export function rankEntryLinkCandidates(candidates: readonly EntryLinkCandidate[], query: string): EntryLinkCandidate[] {
  const trimmed = query.trim();
  if (!trimmed) return [...candidates];
  const match = prepareFuzzySearch(trimmed);
  const scored: Array<{ candidate: EntryLinkCandidate; score: number }> = [];
  for (const candidate of candidates) {
    const byName = match(candidate.name);
    const byDetail = byName ? null : match(candidate.detail);
    const hit = byName ?? byDetail;
    // A name match always outranks a folder or sequence match.
    if (hit) scored.push({ candidate, score: hit.score + (byName ? 1000 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.candidate);
}

/**
 * Link text for a candidate, written from the new entry at `sourcePath`.
 * A primer links to its library note under the primer's name, or to the
 * primer's own heading when the library has one. A plasmid whose file name
 * differs from its name keeps the name as the link text.
 */
export function entryLinkMarkdown(app: App, candidate: EntryLinkCandidate, sourcePath: string): string {
  // A figure is an embed of the whole file, or of its one figure section; an
  // alias would read as a size.
  if (candidate.kind === "figure") {
    return `!${app.fileManager.generateMarkdownLink(candidate.file, sourcePath, candidate.heading ? `#${candidate.heading}` : undefined)}`;
  }
  if (candidate.kind === "trace" || candidate.kind === "attachment") {
    const rel = relativeOwnerLinkPath(sourcePath, candidate.file.path);
    const heading = candidate.heading?.trim();
    if (!/[#|[\]^]/.test(rel) && (!heading || !/[|[\]^]/.test(heading))) {
      return `[[${rel}${heading ? `#${heading}` : ""}]]`;
    }
    const subpath = heading ? `#${encodeURIComponent(heading)}` : "";
    const target = rel.split("/").map(encodeURIComponent).join("/");
    const label = candidate.name.replace(/[\\[\]]/g, "\\$&");
    return `[${label}](<${target}${subpath}>)`;
  }
  const heading = candidate.kind === "primer" && candidate.heading ? primerLinkHeading(candidate.heading) : candidate.heading;
  const subpath = heading ? `#${heading}` : undefined;
  const alias = candidate.kind === "primer" || candidate.name !== candidate.file.basename ? candidate.name : undefined;
  return app.fileManager.generateMarkdownLink(candidate.file, sourcePath, subpath, alias);
}

const EMPTY_FIELD_RE = /^(\s*[-*]\s+)([^:\n[\]]+):\s*$/;
const LINK_SECTION_RE = /^##\s+(?:source links|sources|links)\s*$/i;

function fieldMatches(kind: EntryLinkKind, label: string): boolean {
  const text = label.trim().toLowerCase();
  if (kind === "trace") return /^(?:raw files|trace file\(s\)|sanger traces?|traces?)$/.test(text);
  if (kind === "attachment") return /^(?:attachments?|processed files|dataset\/artifacts|files?)$/.test(text);
  return kind === "plasmid" ? /\bplasmids?\b/.test(text)
    : kind === "primer" ? /^(?:primers?|oligos?)$/.test(text)
      : kind === "material" && /^linked materials$/.test(text);
}

/** Explicit plasmid links written by the entry pickers, or recorded as the source. */
export async function entryLinkedPlasmids(app: App, file: TFile, cache: CachedMetadata | null): Promise<TFile[]> {
  const targets = new Map(entryPropertyTargets(app, file, cache, "source_plasmid").map((target) => [target.path, target]));
  if (!cache?.links?.length) return [...targets.values()];
  const lines = (await app.vault.cachedRead(file)).split(/\r?\n/);
  for (const link of cache.links) {
    const { line, col } = link.position.start;
    const lead = lines[line]?.slice(0, col).match(/^\s*[-*]\s+([^:\n[\]]+):/);
    if (!lead || !fieldMatches("plasmid", lead[1]) || !lines[line].slice(col).startsWith(link.original)) continue;
    const path = link.link.split("#", 1)[0].trim();
    if (!path) continue;
    const target = app.metadataCache.getFirstLinkpathDest(path, file.path);
    if (target?.extension === "md") targets.set(target.path, target);
  }
  return [...targets.values()];
}

function bodyStartLine(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  const close = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---");
  return close > 0 ? close + 1 : 0;
}

/** Index of the first heading matching `re` outside fenced code, or -1. */
function findHeading(lines: readonly string[], from: number, re: RegExp): number {
  const prose = proseLines(lines);
  for (let i = from; i < lines.length; i++) {
    if (prose[i] && re.test(lines[i].trim())) return i;
  }
  return -1;
}

/**
 * For each line, whether it is the scientist's prose: not properties, fenced
 * or indented code (at any fence length) or HTML, by the shared Markdown scanner.
 */
function proseLines(lines: readonly string[]): boolean[] {
  const scanned = markdownBodyLines(lines.join("\n"));
  return lines.map((_, index) => scanned[index]?.active ?? true);
}

/** Where a note's text ends before an unclosed code or HTML block at its end; new text goes there. */
function beforeUnclosedBlock(text: string): number {
  const scanned = markdownBodyLines(text);
  if (!scanned.at(-1)?.blockCloser) return text.length;
  let i = scanned.length - 1;
  while (i > 0 && (scanned[i - 1].block === "code" || scanned[i - 1].block === "html")) i--;
  while (i > 0 && scanned[i - 1].block === "markdown" && !scanned[i - 1].text.trim()) i--;
  return scanned[i]?.start ?? text.length;
}

/**
 * Put figure embeds into the entry, each as its own paragraph: in an existing
 * "## Figures" section, or in a new one before "## Review", or at the end.
 */
export function insertEntryFigures(markdown: string, embeds: readonly string[]): string {
  if (embeds.length === 0) return markdown;
  const lines = markdown.split("\n");
  const bodyStart = bodyStartLine(lines);
  const paragraphs = embeds.flatMap((embed) => [embed, ""]);
  const figures = findHeading(lines, bodyStart, /^##\s+figures\s*$/i);
  if (figures >= 0) {
    let at = figures + 1;
    while (at < lines.length && lines[at].trim() === "") at++;
    lines.splice(at, 0, ...paragraphs);
    return lines.join("\n");
  }
  const review = findHeading(lines, bodyStart, /^##\s+review\s*$/i);
  const block = ["## Figures", "", ...paragraphs];
  if (review >= 0) {
    lines.splice(review, 0, ...block);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", ...block);
  }
  return lines.join("\n");
}

/**
 * Put the picked links into a new entry's body.
 *
 * A link fills the first empty list field that names it ("- Plasmids:",
 * "- Source plasmid:", "- Primers:"). A link with no such field becomes a new
 * list item next to the filled one, or at the top of the "Source Links"
 * section, or in a new "Links" section before "Review".
 */
export function insertEntryLinks(
  markdown: string,
  links: {
    plasmid?: string;
    primer?: string | readonly string[];
    material?: readonly string[];
    trace?: string | readonly string[];
    attachment?: string | readonly string[];
  },
): string {
  const primerLinks = typeof links.primer === "string" ? [links.primer] : (links.primer ?? []);
  const traceLinks = typeof links.trace === "string" ? [links.trace] : (links.trace ?? []);
  const attachmentLinks = typeof links.attachment === "string" ? [links.attachment] : (links.attachment ?? []);
  const values = {
    plasmid: links.plasmid,
    primer: primerLinks.join(", "),
    material: (links.material ?? []).join(", "),
    trace: traceLinks.join(", "),
    attachment: attachmentLinks.join(", "),
  };
  const wanted = (["plasmid", "primer", "material", "trace", "attachment"] as const).filter((kind) => values[kind]);
  if (wanted.length === 0) return markdown;
  const lines = markdown.split("\n");
  const bodyStart = bodyStartLine(lines);

  const unplaced: Array<"plasmid" | "primer" | "material" | "trace" | "attachment"> = [];
  let lastFilled = -1;
  const prose = proseLines(lines);
  for (const kind of wanted) {
    let filled = false;
    for (let i = bodyStart; i < lines.length; i++) {
      if (!prose[i]) continue;
      const field = lines[i].match(EMPTY_FIELD_RE);
      if (!field || !fieldMatches(kind, field[2])) continue;
      lines[i] = `${field[1]}${field[2]}: ${values[kind]}`;
      lastFilled = Math.max(lastFilled, i);
      filled = true;
      break;
    }
    if (!filled) unplaced.push(kind);
  }
  if (unplaced.length === 0) return lines.join("\n");

  const items = unplaced.map((kind) => `- ${kind === "plasmid" ? "Plasmid"
    : kind === "material" ? "Linked materials"
      : kind === "trace" ? (traceLinks.length > 1 ? "Sanger traces" : "Sanger trace")
        : kind === "attachment" ? (attachmentLinks.length > 1 ? "Attachments" : "Attachment")
          : primerLinks.length > 1 ? "Primers" : "Primer"}: ${values[kind]}`);
  if (lastFilled >= 0) {
    lines.splice(lastFilled + 1, 0, ...items);
    return lines.join("\n");
  }
  const section = findHeading(lines, bodyStart, LINK_SECTION_RE);
  if (section >= 0) {
    let at = section + 1;
    while (at < lines.length && lines[at].trim() === "") at++;
    const startsList = at < lines.length && /^\s*[-*]\s/.test(lines[at]);
    lines.splice(at, 0, ...items, ...(startsList ? [] : [""]));
    return lines.join("\n");
  }
  const review = findHeading(lines, bodyStart, /^##\s+review\s*$/i);
  const block = ["## Links", "", ...items, ""];
  if (review >= 0) {
    lines.splice(review, 0, ...block);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", ...block);
  }
  return lines.join("\n");
}

const PROVENANCE_START = "<!-- molbio:cloning-provenance:start -->";

/** Whether the note's own properties already name a project (a value other than empty or null). */
export function entryHasProject(markdown: string): boolean {
  const value = parseSourceFrontmatter(markdown).frontmatter?.project;
  if (Array.isArray(value)) return value.some((item) => item != null && String(item).trim() !== "");
  return value != null && String(value).trim() !== "";
}

/** The note's body outside fenced code and the hidden metadata block: where its own links are. */
function linkableText(markdown: string): string {
  const lines = markdown.split("\n");
  const prose = proseLines(lines);
  const out: string[] = [];
  for (let i = bodyStartLine(lines); i < lines.length; i++) {
    if (lines[i].startsWith(PROVENANCE_START)) break;
    // Inline code is an example, not a link.
    if (prose[i]) out.push(lines[i].replace(/(`+)[^`]*?\1/g, ""));
  }
  return out.join("\n");
}

function resolveRelativeLinkPath(rawPath: string, sourcePath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").trim();
  if (!/^\.\.?\//.test(normalized) || !sourcePath) return normalized;
  const stack = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/")).split("/").filter(Boolean) : [];
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}

/** Whether `text` holds `item` as written: an embed as an embed, a link not as part of an embed. */
function holds(text: string, item: string, sourcePath = "", app?: App): boolean {
  const key = linkKey(item, sourcePath, app);
  if (!key) return text.includes(item);
  for (const match of text.matchAll(LINK_RE)) {
    if (linkKey(match[0], sourcePath, app) === key) return true;
  }
  return false;
}

/** A wiki or Markdown link, embedded or not. */
const LINK_RE = /!?\[\[[^\]\n]+\]\]|!?\[(?:\\.|[^\]\\\n])*\]\((?:<[^>\n]+>|[^)\n]+)\)/g;

/** What a link points at: embed or link, resolved note/file path without ".md", and heading. The alias is left out. */
function linkKey(link: string, sourcePath = "", app?: App): string | null {
  const embed = link.startsWith("!") ? "!" : "";
  const wiki = link.match(/^!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  const md = wiki ? null : link.match(/^!?\[(?:\\.|[^\]\\])*\]\((?:<([^>]+)>|([^)]+))\)$/);
  const raw = wiki?.[1] ?? md?.[1] ?? md?.[2];
  if (raw == null) return null;
  const [rawPath, ...heading] = raw.trim().split("#");
  let resolved = rawPath.trim();
  let section = heading.join("#").trim();
  if (md) {
    try { resolved = decodeURIComponent(resolved); section = decodeURIComponent(section); }
    catch { return null; }
  }
  if (/^\.\.?[\\/]/.test(resolved)) {
    resolved = resolveRelativeLinkPath(resolved, sourcePath);
  } else if (sourcePath && !resolved.includes("/") && app?.metadataCache?.getFirstLinkpathDest) {
    const dest = app.metadataCache.getFirstLinkpathDest(resolved, sourcePath);
    if (dest?.path) resolved = dest.path;
  }
  const file = sourcePath && app ? app.vault.getAbstractFileByPath(resolved) ?? app.vault.getAbstractFileByPath(`${resolved}.md`) : null;
  const path = file?.path ?? resolved.replace(/\.md$/i, "").trim();
  return JSON.stringify([embed, app && sourcePath ? path : path.toLowerCase(), section.toLowerCase()]);
}

/**
 * Record the entry's project: the `project` property, which the Notebook
 * reads, holds `propertyLink`. Also fill an empty Project field with
 * `bodyLink`. A new entry can replace the template's Project placeholder.
 */
export function withEntryProject(text: string, propertyLink: string, bodyLink?: string, options: { keepExisting?: boolean; templateBody?: boolean } = {}): string {
  if (options.keepExisting && entryHasProject(text)) return text;
  const updated = setEntryProject(text, propertyLink);
  return fillProjectBody(updated, bodyLink, options.templateBody);
}

export class EntryProjectPropertiesError extends Error {
  constructor(message = "Could not add the project safely. Check this note’s Properties and try again.") { super(message); }
}

function setEntryProject(markdown: string, propertyLink: string): string {
  // Refuse lone CR: Obsidian-facing Properties readers in this plugin only
  // recognise LF and CRLF, so writing a new fence could hide existing fields.
  const match = /^(\uFEFF?---[ \t]*\r?\n)((?:[^\r\n]*\r?\n)*?)---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!match) throw new EntryProjectPropertiesError();
  const [, opening, yaml] = match;
  const before = parseSourceFrontmatter(markdown).frontmatter;
  const { contents } = parseDocument(yaml, { stringKeys: true, logLevel: "silent" });
  if (!before || (contents && (!isMap(contents) || contents.flow))) throw new EntryProjectPropertiesError();
  const pair = isMap(contents) ? contents.items.find(({ key }) => isScalar(key) && key.value === "project") : undefined;
  const value = JSON.stringify(propertyLink);
  let patched: string;
  if (!pair) {
    const newline = yaml.match(/\r?\n$/)?.[0] ?? opening.match(/\r?\n$/)![0];
    patched = `${yaml}project: ${value}${newline}`;
  } else {
    const key = pair.key;
    const node = pair.value;
    if (!isScalar(key) || !key.range || !(isScalar(node) || isSeq(node)) || !node.range) throw new EntryProjectPropertiesError();
    const colon = /^[ \t]*:/.exec(yaml.slice(key.range[1]));
    if (!colon || /[\r\n]/.test(yaml.slice(key.range[0], key.range[1]))) throw new EntryProjectPropertiesError();
    const afterColon = key.range[1] + colon[0].length;
    const [start, end] = node.range;
    const between = yaml.slice(afterColon, start);
    const token = yaml.slice(start, end);
    if (start < afterColon) throw new EntryProjectPropertiesError();
    if (start === end) patched = `${yaml.slice(0, afterColon)} ${value}${yaml.slice(afterColon)}`;
    else if (isSeq(node) && !node.flow) {
      // Comments on the key or before the list stay where they are. Refuse
      // comments inside the list instead of risking their loss.
      const lineStart = yaml.lastIndexOf("\n", start - 1) + 1;
      if (!/^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)+[ \t]*$/.test(between) || token.includes("#")) {
        throw new EntryProjectPropertiesError();
      }
      patched = `${yaml.slice(0, afterColon)} ${value}${yaml.slice(afterColon, lineStart)}${yaml.slice(end)}`;
    } else if (isScalar(node) && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED")) {
      const header = /^[|>][+\-1-9]*([ \t]*(?:#[^\r\n]*)?\r?\n)/.exec(token);
      if (!header || !/^[ \t]*$/.test(between)) throw new EntryProjectPropertiesError();
      const trailingBlanks = /(?:^|\n)((?:[ \t]*\r?\n)*)$/.exec(token.slice(header[0].length))?.[1] ?? "";
      patched = yaml.slice(0, start) + value + header[1] + trailingBlanks + yaml.slice(end);
    } else {
      // Replace only the token, never the trailing comment or another line.
      if (!/^[ \t]*$/.test(between) || (/[\r\n]/.test(token) && (!isSeq(node) || token.includes("#")))) {
        throw new EntryProjectPropertiesError();
      }
      patched = yaml.slice(0, start) + value + yaml.slice(end);
    }
  }
  const output = opening + patched + markdown.slice(opening.length + yaml.length);
  const after = parseSourceFrontmatter(output).frontmatter;
  if (!after || JSON.stringify(after) !== JSON.stringify({ ...before, project: propertyLink })) throw new EntryProjectPropertiesError();
  return output;
}

function fillProjectBody(markdown: string, bodyLink?: string, templateBody = false): string {
  if (!bodyLink) return markdown;
  const body = markdown.split("\n");
  const prose = proseLines(body);
  for (let i = bodyStartLine(body); i < body.length; i++) {
    if (body[i].startsWith(PROVENANCE_START)) break;
    if (!prose[i]) continue;
    const field = body[i].replace(/\r$/, "").match(templateBody ? /^(\s*[-*]\s+)(Project):.*$/i : EMPTY_FIELD_RE);
    if (field && /^project$/i.test(field[2].trim())) {
      body[i] = `${field[1]}${field[2]}: ${bodyLink}${body[i].endsWith("\r") ? "\r" : ""}`;
      break;
    }
  }
  return body.join("\n");
}

/**
 * Add picked items to an entry that already exists, the way New entry writes
 * them at creation: a link fills its empty field (or joins its filled one), or
 * becomes an item in "Source Links"; a figure goes under "## Figures". Links
 * and embeds the entry already holds are skipped, and the hidden metadata
 * block at the end of the entry stays last. Returns the new text and how many
 * items were added.
 */
export function addToExistingEntry(
  markdown: string,
  links: { plasmid?: string[]; primer?: string[]; material?: string[]; trace?: string[]; attachment?: string[] },
  embeds: readonly string[],
  sourcePath = "",
  app?: App,
): { markdown: string; added: number } {
  const marker = markdown.lastIndexOf(`\n${PROVENANCE_START}`);
  const before = marker >= 0 ? marker + 1 : markdown.length;
  const split = beforeUnclosedBlock(markdown.slice(0, before));
  let head = markdown.slice(0, split);
  const tail = markdown.slice(split);
  const own = linkableText(markdown);
  const fresh = (items: readonly string[] | undefined): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items ?? []) {
      const key = linkKey(item, sourcePath, app) ?? item;
      if (seen.has(key) || holds(own, item, sourcePath, app)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  };
  const wanted = {
    plasmid: fresh(links.plasmid),
    primer: fresh(links.primer),
    material: fresh(links.material),
    trace: fresh(links.trace),
    attachment: fresh(links.attachment),
  };
  const figures = fresh(embeds);
  const added = wanted.plasmid.length + wanted.primer.length + wanted.material.length + wanted.trace.length + wanted.attachment.length + figures.length;
  if (added === 0) return { markdown, added };

  // A field the entry already filled takes the new links after its own.
  const lines = head.split("\n");
  const prose = proseLines(lines);
  for (const kind of ["plasmid", "primer", "material", "trace", "attachment"] as const) {
    if (wanted[kind].length === 0) continue;
    let empty = false;
    let filled = -1;
    for (let i = bodyStartLine(lines); i < lines.length; i++) {
      if (!prose[i]) continue;
      const blank = lines[i].match(EMPTY_FIELD_RE);
      if (blank && fieldMatches(kind, blank[2])) { empty = true; break; }
      const field = lines[i].match(/^(\s*[-*]\s+)([^:\n[\]]+):\s*\S.*$/);
      if (field && filled < 0 && fieldMatches(kind, field[2])) filled = i;
    }
    if (!empty && filled >= 0) {
      lines[filled] = `${lines[filled].replace(/\s+$/, "")}, ${wanted[kind].join(", ")}`;
      wanted[kind] = [];
    }
  }
  head = lines.join("\n");
  const trailing = head.match(/\n*$/)?.[0] ?? "";
  head = insertEntryFigures(insertEntryLinks(head, {
    ...(wanted.plasmid.length ? { plasmid: wanted.plasmid.join(", ") } : {}),
    ...(wanted.primer.length ? { primer: wanted.primer } : {}),
    ...(wanted.material.length ? { material: wanted.material } : {}),
    ...(wanted.trace.length ? { trace: wanted.trace } : {}),
    ...(wanted.attachment.length ? { attachment: wanted.attachment } : {}),
  }), figures);
  if (!head.endsWith(trailing)) head = head.replace(/\n*$/, trailing || "\n");
  return { markdown: head + tail, added };
}

/** Input suggest for one picker. Tracks whether its popover is showing. */
export class EntryLinkSuggest extends AbstractInputSuggest<EntryLinkCandidate> {
  private showing = false;
  private canOpen = true;

  constructor(
    app: App,
    inputEl: HTMLInputElement,
    private readonly candidates: () => Promise<readonly EntryLinkCandidate[]>,
    openOnFocus = true,
  ) {
    super(app, inputEl);
    this.limit = 50;
    if (!openOnFocus) {
      this.canOpen = false;
      inputEl.addEventListener("blur", () => { this.canOpen = false; });
      inputEl.addEventListener("input", () => { this.canOpen = true; }, { capture: true });
      inputEl.addEventListener("click", () => {
        if (!this.showing) inputEl.dispatchEvent(new Event("input"));
      });
    }
  }

  get isShowing(): boolean {
    return this.showing;
  }

  open(): void {
    if (!this.canOpen) return;
    super.open();
    this.showing = true;
  }

  close(): void {
    super.close();
    this.showing = false;
  }

  protected async getSuggestions(query: string): Promise<EntryLinkCandidate[]> {
    return rankEntryLinkCandidates(await this.candidates(), query);
  }

  renderSuggestion(candidate: EntryLinkCandidate, el: HTMLElement): void {
    el.addClass("mod-complex", "molbio-entry-link-suggestion");
    const content = el.createDiv({ cls: "suggestion-content" });
    content.createDiv({ cls: "suggestion-title", text: candidate.name });
    content.createDiv({ cls: "suggestion-note", text: candidate.detail });
  }
}
