/** Revision-bound, local review notes. Paths come only from resolved graph
 * edges; display names and IDs are never used to resolve another record. */
import type { App } from "obsidian";
import type { NotebookGraph } from "./notebook-graph";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { extractFirstPlasmidBlock } from "./vault-utils";
import { parsePlasmidBlock } from "./plasmid/parse";
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "./vault-revision";
import { portableSourcePathReason, sanitizePortablePathSegment } from "./portable-path";
import { isResearchFrontmatterPrivate } from "./notebook-research";
import { analyzeNotebookSubject, notebookReviewIssueReasons } from "./notebook-review";
import {
  assessResultSourceRevision, captureResultSourceRevision, computeSourceRevisionForScope,
  normalizeResultSourceRevision, resultSourceFromNote, type ResultSourceRevision, type ResultSourceObservation,
} from "./result-source-revision";

export interface ReviewRecord {
  path: string;
  role: string;
  title: string;
  ids: string[];
  revision: VaultRevision;
  private: boolean;
  sequence?: { length: number; topology: string; checksum: VaultRevision | null };
  primers: Array<{ id?: string; name?: string; sequence: string }>;
  /** Original computation input, if this result recorded one. */
  resultSource?: ResultSourceRevision;
  /** Scientific input as it stood at review time, separately from the result. */
  reviewedSource?: ResultSourceRevision;
}

export interface ReviewNoteManifest {
  schema: "molbio.review-note.v1";
  createdAt: string;
  selectedPath: string;
  records: ReviewRecord[];
}

export interface ReviewNotePreview {
  path: string;
  content: string;
  manifest: ReviewNoteManifest;
  fingerprint: string;
}

export interface ReviewNoteReader {
  graph(): Promise<NotebookGraph & { sourceContents?: ReadonlyMap<string, string> }>;
  /** null means absent; exceptions mean unreadable and must block creation. */
  read(path: string): Promise<string | null>;
}

const RELATED_ROLES = /^(primer|material|stock|inventory|report|analysis|result|evidence|trace|verification|operation-report)$/;
const SAFE_PATH = (path: string): boolean => Boolean(path && path === path.trim()
  && !path.includes("\\") && !portableSourcePathReason(path));
const MAX_NOTE_BYTES = 4 * 1024 * 1024;

/** Markdown links use encoded, vault-root-relative targets including .md.
 * Unlike short wikilinks these stay unambiguous with duplicate basenames,
 * and names containing #, brackets or pipes cannot create phantom nodes. */
export function reviewRecordLink(path: string): string {
  if (!SAFE_PATH(path)) throw new Error("Review source must be an exact vault path.");
  return `[${path.replace(/[\\[\]`*_]/g, "\\$&")}](</${path.split("/").map(encodeURIComponent).join("/")}>)`;
}

export function reviewScopePaths(graph: NotebookGraph, selectedPath: string): string[] {
  if (!SAFE_PATH(selectedPath)) throw new Error("Choose an existing vault note.");
  const nodes = new Map(graph.nodes.filter((node) => !node.missing && !node.referencedOnly).map((node) => [node.path, node]));
  const paths = new Set([selectedPath]);
  // Do not traverse shared primer libraries, inventory hubs or a second
  // construct into another experiment. Results can contribute their own
  // primer/material records, one hop beyond the selected construct.
  const queue = [selectedPath];
  for (let i = 0; i < queue.length; i++) {
    for (const edge of graph.relations) {
      const other = edge.fromPath === queue[i] ? edge.toPath : edge.toPath === queue[i] ? edge.fromPath : null;
      if (!other || paths.has(other) || !SAFE_PATH(other)) continue;
      const node = nodes.get(other);
      if (!node || !RELATED_ROLES.test(node.role)) continue;
      if (i > 0 && !/^(primer|material|stock|inventory)$/.test(node.role)) continue;
      paths.add(other);
      if (i === 0 && /report|analysis|result|evidence|verification/.test(node.role)) queue.push(other);
    }
  }
  return [selectedPath, ...[...paths].filter((path) => path !== selectedPath).sort()];
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function molecule(source: string) {
  const block = extractFirstPlasmidBlock(source);
  const parsed = block ? parsePlasmidBlock(block) : null;
  return parsed?.ok ? parsed.plasmid : undefined;
}

function containsPrivate(value: unknown, depth = 0): boolean {
  if (depth > 20) return true;
  if (Array.isArray(value)) return value.some((item) => containsPrivate(item, depth + 1));
  const record = object(value);
  return Boolean(record && (isResearchFrontmatterPrivate(record)
    || Object.values(record).some((item) => containsPrivate(item, depth + 1))));
}
function record(path: string, source: string, role: string): ReviewRecord {
  const parsed = parseSourceFrontmatter(source);
  const fm = parsed.frontmatter ?? {};
  const plasmid = molecule(source);
  const identifiers = Array.isArray(fm.identifiers) ? fm.identifiers.flatMap((value) => {
    const identifier = object(value);
    return text(identifier?.value) ? [`${text(identifier?.scheme) ?? "ID"}: ${text(identifier?.value)}`] : [];
  }) : [];
  const ids = [...new Set([fm.molbio_id, fm["molbio-id"], fm.id, plasmid?.id, ...identifiers].map(text).filter((id): id is string => Boolean(id)))];
  const primerRows = Array.isArray(fm.primers) ? fm.primers : /primer/i.test(role) ? [fm] : [];
  return {
    path, role, title: text(fm.title) ?? text(fm.name) ?? plasmid?.name ?? path,
    ids, revision: computeVaultRevision(source),
    private: parsed.present && !parsed.frontmatter || containsPrivate(fm),
    ...(plasmid ? { sequence: { length: plasmid.length, topology: plasmid.topology,
      checksum: plasmid.sequence ? computeVaultRevision(plasmid.sequence) : null } } : {}),
    primers: primerRows.flatMap((row) => {
      const primer = object(row);
      const sequence = text(primer?.sequence);
      return sequence ? [{ id: text(primer?.id), name: text(primer?.name), sequence }] : [];
    }),
    resultSource: resultSourceFromNote(source),
  };
}

/** Fresh source bytes, never Notebook's cached rows or metadata-cache values. */
export async function buildReviewNote(
  reader: ReviewNoteReader,
  selectedPath: string,
  createdAt = new Date().toISOString(),
): Promise<ReviewNotePreview> {
  const graph = await reader.graph();
  const paths = reviewScopePaths(graph, selectedPath);
  const sources = new Map<string, string>();
  const nodes = new Map(graph.nodes.map((node) => [node.path, node]));
  const records: ReviewRecord[] = [];
  for (const path of paths) {
    const source = await reader.read(path);
    if (source === null) throw new Error(`Review source missing or moved: ${path}. Refresh the graph and preview.`);
    if (new TextEncoder().encode(source).length > MAX_NOTE_BYTES) throw new Error(`Review source too large: ${path}`);
    if (graph.sourceContents && graph.sourceContents.get(path) !== source) {
      throw new Error(`Review source changed after graph indexing: ${path}. Refresh preview.`);
    }
    // Reviews are snapshots, not new experimental results. Do not recursively
    // include earlier packets each time the same construct is reviewed.
    if (path !== selectedPath && readReviewNoteManifest(source)) continue;
    sources.set(path, source);
    records.push(record(path, source, nodes.get(path)?.role ?? "note"));
  }
  const selected = records[0];
  const selectedMolecule = molecule(sources.get(selectedPath)!);
  for (const item of records) {
    if (!/report|result|analysis|verification|evidence/.test(item.role)) continue;
    const path = item.resultSource?.path ?? (selectedMolecule ? selectedPath : undefined);
    if (!path) continue;
    let source = sources.get(path);
    if (source === undefined) {
      const read = await reader.read(path);
      if (read !== null) {
        if (new TextEncoder().encode(read).length > MAX_NOTE_BYTES) throw new Error(`Review source too large: ${path}`);
        sources.set(path, read);
        source = read;
      }
    }
    const plasmid = source === undefined ? undefined : molecule(source);
    if (plasmid) {
      item.reviewedSource = captureResultSourceRevision(path, plasmid);
      // This comparison snapshot is rebuilt for consent, not a new result.
      // Keep the preview stable when the reviewed scientific input is unchanged.
      delete item.reviewedSource.capturedAt;
    }
  }
  // External computation sources are identity-bearing reviewed records too.
  for (const [path, source] of sources) {
    if (!records.some((item) => item.path === path)) records.push(record(path, source, "source"));
  }
  // Refuse a mixed snapshot when an agent edits an earlier read while later
  // sources are loading. Full hashes also catch equal-size/equal-mtime edits.
  for (const [path, source] of sources) {
    if (await reader.read(path) !== source) throw new Error(`Review source changed while reading: ${path}. Refresh preview.`);
  }
  const manifest: ReviewNoteManifest = { schema: "molbio.review-note.v1", createdAt, selectedPath, records };
  const selectedContent = sources.get(selectedPath)!;
  const fm = parseSourceFrontmatter(selectedContent).frontmatter ?? {};
  const review = analyzeNotebookSubject({
    path: selectedPath, name: selected.title, content: selectedContent, frontmatter: fm,
    kind: selectedMolecule ? "plasmid" : text(fm["molbio-kind"]) ?? text(fm.type) ?? "note",
    molbioId: selected.ids[0], length: selectedMolecule?.length,
    hasSequence: Boolean(selectedMolecule?.sequence), sequenceLength: selectedMolecule?.sequence?.length,
    operation: text(fm["molbio-operation"]), operationStatus: text(fm["molbio-operation-status"]),
  }, { knownNotePaths: graph.nodes.filter((node) => !node.missing).map((node) => node.path) });
  const issues = notebookReviewIssueReasons(review.reasons);
  const isPrivate = records.some((item) => item.private
    // The privacy of a missing/unreadable computation source is unknown.
    || item.resultSource && !sources.has(item.resultSource.path));
  const path = `MolBio/Design Review Packets/${sanitizePortablePathSegment(selected.title, { fallback: "Review" })} review.md`;
  const lines = [
    "---", "type: molbio-operation-report", "molbio-kind: operation-report", "molbio-operation: notebook-review", "molbio-operation-status: warning",
    `molbio_id: mbr_review_${computeVaultRevision(`${selectedPath}\n${createdAt}`).slice(7, 27)}`,
    `title: ${JSON.stringify(`Review - ${selected.title.replace(/[\[\]]/g, "")}`)}`,
    `molbio-private: ${isPrivate}`, `molbio-parent-notes: ${JSON.stringify(records.map((item) => item.path))}`, "---", "",
    `# Review - ${plain(selected.title)}`, "", `Built: ${createdAt}`, "",
    `Construct: ${reviewRecordLink(selectedPath)}`, "",
    isPrivate ? "Privacy: private source records included. This review is private and excluded from public exports."
      : "Privacy: no included record is marked private. Review the export privacy preview before sharing.", "",
    "## Review reasons", "",
    ...(issues.length ? issues.map((issue) => `- ${plain(issue.label)}: ${plain(issue.detail)} Next: ${plain(issue.action)}`)
      : ["- No blocking review issues found in the selected source snapshot."]), "",
    "## Next actions", "",
    ...review.suggestedActions.map((action) => `- ${plain(action)}`), "",
    "## Reviewed records", "",
    ...records.flatMap((item) => [
      `- ${reviewRecordLink(item.path)} (${plain(item.role)}${item.private ? "; private" : ""})`,
      `  - Title: ${plain(item.title)}`,
      `  - IDs: ${item.ids.length ? item.ids.map(plain).join(", ") : "not recorded"}`,
      `  - Exact note revision: ${item.revision}`,
      ...(item.sequence ? [`  - Sequence: ${item.sequence.length} bp; ${item.sequence.topology}; ${item.sequence.checksum ?? "sequence not recorded; checksum unavailable"}`] : []),
      ...item.primers.map((primer) => `  - Primer: ${plain(primer.name ?? "unnamed")}; ID: ${plain(primer.id ?? "not recorded")}; sequence: ${plain(primer.sequence)}`),
    ]), "", "## Result source checks at review time", "",
    ...records.filter((item) => /report|result|analysis|verification|evidence/.test(item.role)).map((item) => {
      const input = item.reviewedSource;
      const status = assessResultSourceRevision(item.resultSource, input ? { state: "available", revision: input.revision } : { state: "unknown" });
      return `- ${reviewRecordLink(item.path)}: ${status.label}. ${status.description}`;
    }), "", "These checks describe the build time above. To check this saved review against current sources, open this note and run **Design review packet**, or select it in Notebook and choose **Review Report**. No review content is rewritten by the check.",
    "", "## Exact reviewed revisions", "", "```json", JSON.stringify(manifest, null, 2), "```", "",
  ];
  const content = lines.join("\n");
  return { path, content, manifest, fingerprint: computeVaultRevision(content) };
}

function plain(value: string): string {
  // Metadata is displayed as text, not interpreted as a user-supplied link.
  return value.replace(/[\r\n]/g, " ").replace(/[\\`*_[\]<>#]/g, "\\$&");
}

export function readReviewNoteManifest(source: string): ReviewNoteManifest | null {
  for (const match of source.matchAll(/^```json[^\n]*\n([\s\S]*?)^```/gm)) {
    try {
      const value = JSON.parse(match[1]);
      if (value.schema !== "molbio.review-note.v1" || !SAFE_PATH(value.selectedPath)
        || typeof value.createdAt !== "string" || !Array.isArray(value.records)) continue;
      if (!value.records.every((item: ReviewRecord) => item && SAFE_PATH(item.path) && isVaultRevision(item.revision)
        && typeof item.role === "string" && (!item.resultSource || normalizeResultSourceRevision(item.resultSource))
        && (!item.reviewedSource || normalizeResultSourceRevision(item.reviewedSource)))) continue;
      return value;
    } catch { /* Not a review manifest. */ }
  }
  return null;
}

export interface ReviewRecordCheck {
  path: string;
  recordState: "unchanged" | "changed" | "missing" | "unknown";
  resultLabel?: string;
  sinceReviewLabel?: string;
}

/** No five-card rail limit here: check every result in the saved review. */
export async function assessReviewNote(reader: Pick<ReviewNoteReader, "read">, manifest: ReviewNoteManifest): Promise<ReviewRecordCheck[]> {
  const reads = new Map<string, string | null | undefined>();
  const read = async (path: string) => {
    if (!reads.has(path)) {
      try { reads.set(path, await reader.read(path)); } catch { reads.set(path, undefined); }
    }
    return reads.get(path);
  };
  const observation = async (source: ResultSourceRevision | undefined): Promise<ResultSourceObservation> => {
    if (!source) return { state: "unknown" };
    const content = await read(source.path);
    if (content === null) return { state: "missing" };
    const plasmid = content === undefined ? undefined : molecule(content);
    return plasmid ? { state: "available", revision: computeSourceRevisionForScope(plasmid, source.scope) } : { state: "unknown" };
  };
  const checks: ReviewRecordCheck[] = [];
  for (const item of manifest.records) {
    const content = await read(item.path);
    const check: ReviewRecordCheck = { path: item.path, recordState: content === null ? "missing" : content === undefined ? "unknown"
      : computeVaultRevision(content) === item.revision ? "unchanged" : "changed" };
    if (/report|result|analysis|verification|evidence/.test(item.role)) {
      const result = assessResultSourceRevision(item.resultSource, await observation(item.resultSource));
      const reviewed = assessResultSourceRevision(item.reviewedSource, await observation(item.reviewedSource));
      check.resultLabel = result.label;
      check.sinceReviewLabel = reviewed.state === "changed" ? "Recorded result is older than its source since this review"
        : reviewed.state === "current" ? "Source unchanged since review" : reviewed.label;
    }
    checks.push(check);
  }
  return checks;
}

export class ReviewNoteChangedError extends Error {
  constructor(readonly preview: ReviewNotePreview) { super("Sources changed. Review the rebuilt preview, then create again."); }
}

/** Used as the safe writer's content callback, after any collision dialog. */
export async function recheckReviewNote(reader: ReviewNoteReader, preview: ReviewNotePreview): Promise<string> {
  const latest = await buildReviewNote(reader, preview.manifest.selectedPath, preview.manifest.createdAt);
  if (latest.fingerprint !== preview.fingerprint) throw new ReviewNoteChangedError(latest);
  return preview.content;
}

export function reviewNoteReader(app: App, graph: ReviewNoteReader["graph"]): ReviewNoteReader {
  return {
    graph,
    async read(path) {
      if (!SAFE_PATH(path)) throw new Error("Invalid review source path.");
      const file = app.vault.getFileByPath(path);
      if (!file) return null;
      if (file.stat.size > MAX_NOTE_BYTES) throw new Error(`Review source too large: ${path}`);
      const source = await app.vault.read(file);
      if (app.vault.getFileByPath(path) !== file || file.path !== path) throw new Error(`Review source moved: ${path}`);
      return source;
    },
  };
}
