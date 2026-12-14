/**
 * notebook-evidence-matrix.ts - Pure coverage/gap summaries for ELN-quality review.
 */

import type { ResearchNoteKind, ResearchObject } from "./notebook-research";
import type { App, TFile } from "obsidian";
import { computeVaultBinaryRevision, normalizeVaultRevision, type VaultRevision } from "./vault-revision";
import { registeredNotebookArtifacts } from "./notebook-classify";
import { parseMolBioNotebookMarkdown } from "./notebook-schema";
import { noteReferencePath } from "./note-references";

export interface NotebookEvidenceReference {
  name: string;
  path?: string;
  /** Multiple recorded hashes must all agree with the current bytes. */
  hashes?: unknown[];
  reviewed?: boolean;
  reviewRevisions?: string[];
  reviewReferenceChanged?: boolean;
  /** The shared alignment checker verified the saved review against its sources. */
  currentAlignmentReview?: boolean;
  /** Another entry's own review of a file the project already lists: shown under that entry, counted as a file once. */
  repeat?: boolean;
  /** The note whose properties or text record this file, when that is not the note the record is listed under. */
  owner?: string;
  /** The saved alignment reviews this record belongs to, each by its note and its evidence hash: the same review reached by two routes is one review, and a file two reviews share keeps both. */
  reviewIds?: string[];
  /** The construct whose direct review this row carries. Distinct direct reviews can share a trace. */
  directReviewOwner?: string;
  directReferenceUnreadable?: boolean;
}

export type EvidenceSourceState = "source unchanged" | "source changed" | "source not recorded" | "source not checked";

type EvidenceReadOutcome = "read" | "timed out" | "too large" | "failed";

export class NotebookEvidenceReadError extends Error {
  constructor(readonly outcome: "timed out" | "too large") { super(outcome); }
}

export interface NotebookEvidenceItem {
  reference: NotebookEvidenceReference;
  file: TFile | null;
  /** What names the file this record points to, also when it is missing: see `notebookEvidenceKey`. */
  key?: string;
  source: EvidenceSourceState;
  reviewMatches?: boolean;
  readFailed?: boolean;
  recheckOutcome?: EvidenceReadOutcome;
}

export function evidenceReviewLabel(item: NotebookEvidenceItem): "reviewed" | "reviewed earlier" | "review needed" | "could not check" {
  if (!item.reference.reviewed) return "review needed";
  if (item.reference.directReviewOwner && (!item.file || item.readFailed || item.reference.directReferenceUnreadable)) return "could not check";
  return item.file && item.reviewMatches ? "reviewed" : "reviewed earlier";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function isGeneratedEvidenceReport(fm: Record<string, unknown> | undefined): boolean {
  return fm?.["molbio-kind"] === "operation-report" || fm?.type === "molbio-operation-report";
}

/** A filename is a display name. Only a stored path or an explicit link identifies a file. */
export function notebookArtifactReferences(fm: Record<string, unknown> | undefined, content?: string): NotebookEvidenceReference[] {
  const isReport = isGeneratedEvidenceReport(fm);
  const references: NotebookEvidenceReference[] = (["artifacts", "molbio-artifacts"] as const).flatMap(key => {
    const entries = fm?.[key];
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((original: unknown) => {
      const raw = record(original);
      const text = nonempty(original);
      const path = nonempty(raw?.path) ?? (text && (isReport || /^!?\[\[/.test(text)) ? text : undefined);
      const name = nonempty(raw?.name) ?? nonempty(raw?.filename) ?? nonempty(raw?.artifact) ?? path ?? text;
      if (!name) return [];
      const scan = record(raw?.scanEvidence);
      return [{
        name,
        path,
        hashes: [raw?.checksum, raw?.sha256, scan?.checksum, scan?.revision].filter(value => value != null && value !== ""),
      }];
    });
  });
  // The registration reader also recognizes top-level artifact and file paths.
  for (const { name, path, checksum } of registeredNotebookArtifacts({ ...fm, artifacts: undefined, "molbio-artifacts": undefined })) {
    if (path) references.push({ name, path, hashes: checksum ? [checksum] : [] });
  }
  if (isReport && content) {
    try {
      const cell = parseMolBioNotebookMarkdown(content).cells.find(item =>
        item.title === "Structured report" && item.language === "json");
      const artifacts = cell && record(JSON.parse(cell.body))?.artifacts;
      if (Array.isArray(artifacts)) for (const value of artifacts) {
        const raw = record(value);
        const path = nonempty(raw?.path);
        if (path) references.push({
          name: nonempty(raw?.label) ?? path, path,
          hashes: [raw?.sha256, raw?.checksum].filter(value => value != null && value !== ""),
        });
      }
    } catch {
      // The properties are still usable if the structured report is damaged.
    }
  }
  return references;
}

export function resolveNotebookEvidenceFile(app: App, path: string | undefined, notePath: string): TFile | null {
  if (!path) return null;
  const wiki = /^!?\[\[([^\]]+)\]\]$/.exec(path);
  const target = (wiki ? wiki[1].split(/[|#]/, 1)[0] : path).trim();
  if (!target || /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(target)) return null;
  if (wiki && /^\.\.?[\\/]/.test(target)) {
    const relative = app.vault.getAbstractFileByPath(noteReferencePath(target, app, notePath));
    return relative && "extension" in relative ? relative as TFile : null;
  }
  if (target.split(/[\\/]/).includes("..")) return null;
  const exact = app.vault?.getAbstractFileByPath?.(target);
  if (!wiki) return exact && "extension" in exact ? exact as TFile : null;
  const linked = app.metadataCache?.getFirstLinkpathDest?.(target, notePath);
  if (linked && app.vault.getAbstractFileByPath(linked.path) === linked) return linked;
  return exact && "extension" in exact ? exact as TFile : null;
}

/** Use a link's explicit relative or vault-qualified target even when it is missing. A rejected plain path keeps its own spelling. */
export function notebookEvidenceKey(app: App, path: string | undefined, notePath: string): string | undefined {
  const file = resolveNotebookEvidenceFile(app, path, notePath);
  if (file || !path) return file?.path ?? path;
  const target = /^!?\[\[([^\]]+)\]\]$/.exec(path)?.[1].split(/[|#]/, 1)[0].trim();
  if (target && /^\.\.?[\\/]/.test(target)) return noteReferencePath(target, app, notePath);
  if (target?.includes("/") && !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(target)
    && !target.split(/[\\/]/).includes("..")) return target;
  return path;
}

/** Fold a second record of the same file into the first, so the file is listed and counted once. */
export function absorbNotebookEvidenceReference(existing: NotebookEvidenceReference, reference: NotebookEvidenceReference): void {
  // The row keeps every review whose record it holds, so a repeat of one of them is still known as a repeat.
  if (reference.reviewIds?.length) existing.reviewIds = [...new Set([...existing.reviewIds ?? [], ...reference.reviewIds])];
  existing.directReviewOwner ??= reference.directReviewOwner;
  existing.directReferenceUnreadable ||= reference.directReferenceUnreadable;
  existing.hashes = [...(existing.hashes ?? []), ...(reference.hashes ?? [])];
  existing.reviewed ||= reference.reviewed;
  existing.currentAlignmentReview ||= reference.currentAlignmentReview;
  existing.reviewReferenceChanged ||= reference.reviewReferenceChanged;
  existing.reviewRevisions = [...(existing.reviewRevisions ?? []), ...(reference.reviewRevisions ?? [])];
}

export function mergeNotebookEvidenceReferences(
  app: App, references: readonly NotebookEvidenceReference[], notePath: string,
): NotebookEvidenceReference[] {
  const byPath = new Map<string, NotebookEvidenceReference>();
  const merged: NotebookEvidenceReference[] = [];
  for (const reference of references) {
    const key = notebookEvidenceKey(app, reference.path, reference.owner ?? notePath);
    const existing = key && byPath.get(key);
    if (existing) {
      absorbNotebookEvidenceReference(existing, reference);
    } else {
      const copy = { ...reference };
      merged.push(copy);
      if (key) byPath.set(key, copy);
    }
  }
  return merged;
}

function evidenceRevision(value: unknown): VaultRevision | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  const hash = clean.replace(/^sha-?256[:=]\s*/i, "");
  return /^[0-9a-f]{64}$/i.test(hash) ? normalizeVaultRevision(`sha256:${hash}`) : normalizeVaultRevision(clean);
}

/** Scope the byte reads to a single refresh, sharing reads for repeated references. */
export function notebookEvidenceReader(
  app: App,
  readBytes: (file: TFile) => Promise<ArrayBuffer | Uint8Array> = file => app.vault.readBinary(file),
  recheck?: TFile,
  /** False for a file whose real path leaves the vault: it is never read, and the record shows as a missing file. */
  contained?: (file: TFile) => Promise<boolean>,
) {
  type ReadResult = { outcome: EvidenceReadOutcome; revision?: VaultRevision };
  const reads = new Map<TFile, { path: string; mtime: number; size: number; pending: Promise<ReadResult> }>();
  const readRevision = async (file: TFile): Promise<ReadResult> => {
    const { path, stat: { size, mtime } } = file;
    try {
      const bytes = await readBytes(file);
      if (bytes.byteLength !== size || file.path !== path || file.stat.size !== size || file.stat.mtime !== mtime
        || app.vault.getAbstractFileByPath(path) !== file) return { outcome: "failed" };
      return { outcome: "read", revision: computeVaultBinaryRevision(bytes) };
    } catch (error) {
      return { outcome: error instanceof NotebookEvidenceReadError ? error.outcome : "failed" };
    }
  };
  return async (reference: NotebookEvidenceReference, notePath: string): Promise<NotebookEvidenceItem> => {
    let file = resolveNotebookEvidenceFile(app, reference.path, notePath);
    if (file && contained && !await contained(file)) file = null;
    const reviewRevisions = reference.reviewRevisions?.map(evidenceRevision) ?? [];
    const hashes = [...(reference.hashes?.map(evidenceRevision) ?? []), ...reviewRevisions];
    let source: EvidenceSourceState = hashes.length ? "source not checked" : "source not recorded";
    let reviewMatches = reference.currentAlignmentReview === true;
    let recheckOutcome: EvidenceReadOutcome | undefined;
    let readFailed = false;
    if (file && (file === recheck || hashes.some(Boolean))) {
      let read = reads.get(file);
      if (!read || read.path !== file.path || read.mtime !== file.stat.mtime || read.size !== file.stat.size) {
        read = { path: file.path, mtime: file.stat.mtime, size: file.stat.size, pending: readRevision(file) };
        reads.set(file, read);
      }
      const { revision, outcome } = await read.pending;
      const rechecked = file === recheck;
      if (resolveNotebookEvidenceFile(app, reference.path, notePath) !== file) file = null;
      const sameFile = file && file.path === read.path && file.stat.mtime === read.mtime && file.stat.size === read.size;
      readFailed = !sameFile || outcome !== "read";
      if (rechecked) recheckOutcome = sameFile ? outcome : "failed";
      if (sameFile && revision) {
        if (reference.reviewReferenceChanged || hashes.some(hash => hash != null && hash !== revision)) source = "source changed";
        else if (hashes.length && hashes.every(hash => hash === revision)) source = "source unchanged";
        reviewMatches ||= reviewRevisions.some(hash => hash === revision);
      }
    }
    return { reference, file, key: notebookEvidenceKey(app, reference.path, notePath), source, reviewMatches, recheckOutcome, readFailed };
  };
}

export function summarizeNotebookEvidence(items: readonly NotebookEvidenceItem[]): string {
  const count = (predicate: (item: NotebookEvidenceItem) => boolean) => items.filter(predicate).length.toLocaleString();
  const fileKey = (item: NotebookEvidenceItem) => item.file?.path ?? item.key ?? item.reference.path ?? item.reference.name;
  // A file one entry's review repeats is counted once, in each state any of its records is in.
  const tally = (predicate: (item: NotebookEvidenceItem) => boolean): number => {
    const listed = items.filter(item => !item.reference.repeat && predicate(item));
    const seen = new Set(listed.map(fileKey));
    const extra = new Set(items.filter(item => item.reference.repeat && predicate(item)).map(fileKey).filter(key => !seen.has(key)));
    return listed.length + extra.size;
  };
  const parts = [`${tally(item => !item.file && !item.reference.path).toLocaleString()} metadata only`,
    `${tally(item => !!item.file).toLocaleString()} file available`,
    `${tally(item => item.source === "source unchanged").toLocaleString()} source unchanged`, `${count(item => evidenceReviewLabel(item) === "reviewed")} reviewed`];
  const missing = tally(item => !item.file && !!item.reference.path);
  if (missing) parts.push(`${missing.toLocaleString()} file missing`);
  const earlier = items.filter(item => evidenceReviewLabel(item) === "reviewed earlier").length;
  if (earlier) parts.push(`${earlier.toLocaleString()} reviewed earlier`);
  const unreadable = items.filter(item => evidenceReviewLabel(item) === "could not check").length;
  if (unreadable) parts.push(`${unreadable.toLocaleString()} could not check`);
  for (const state of ["source not recorded", "source changed", "source not checked"] as const) {
    const total = tally(item => item.source === state);
    if (total) parts.push(`${total.toLocaleString()} ${state}`);
  }
  return parts.join(" · ");
}

export interface NotebookEvidenceMatrixRow {
  kind: ResearchNoteKind;
  count: number;
  withCitation: number;
  withArtifacts: number;
  withInventory: number;
  withLinks: number;
  ready: number;
  gaps: number;
}

export interface NotebookEvidenceMatrix {
  rows: NotebookEvidenceMatrixRow[];
  totals: Omit<NotebookEvidenceMatrixRow, "kind">;
  gapReasons: Array<{ kind: ResearchNoteKind; title: string; reasons: string[] }>;
}

const KIND_ORDER: ResearchNoteKind[] = [
  "project",
  "experiment",
  "protocol",
  "article",
  "artifact",
  "dataset",
  "result",
  "sample",
  "material",
  "eln-sync",
];

export function buildNotebookEvidenceMatrix(objects: ResearchObject[]): NotebookEvidenceMatrix {
  const rows = new Map<ResearchNoteKind, NotebookEvidenceMatrixRow>();
  const gapReasons: NotebookEvidenceMatrix["gapReasons"] = [];

  for (const object of objects) {
    const kind = object.kind;
    const row = rows.get(kind) ?? emptyRow(kind);
    const citation = hasCitation(object);
    const artifacts = hasArtifacts(object);
    const inventory = hasInventory(object);
    const links = (object.links?.length ?? 0) > 0;
    const reasons = evidenceGapReasons(object);

    row.count++;
    if (citation) row.withCitation++;
    if (artifacts) row.withArtifacts++;
    if (inventory) row.withInventory++;
    if (links) row.withLinks++;
    if (reasons.length === 0) row.ready++;
    row.gaps += reasons.length;
    rows.set(kind, row);

    if (reasons.length > 0) {
      gapReasons.push({ kind, title: object.title, reasons });
    }
  }

  const orderedRows = [...rows.values()].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.kind.localeCompare(b.kind));
  const totals = orderedRows.reduce<Omit<NotebookEvidenceMatrixRow, "kind">>(
    (acc, row) => ({
      count: acc.count + row.count,
      withCitation: acc.withCitation + row.withCitation,
      withArtifacts: acc.withArtifacts + row.withArtifacts,
      withInventory: acc.withInventory + row.withInventory,
      withLinks: acc.withLinks + row.withLinks,
      ready: acc.ready + row.ready,
      gaps: acc.gaps + row.gaps,
    }),
    { count: 0, withCitation: 0, withArtifacts: 0, withInventory: 0, withLinks: 0, ready: 0, gaps: 0 },
  );

  return { rows: orderedRows, totals, gapReasons };
}

export function evidenceGapReasons(object: ResearchObject, hasArtifactFile?: boolean): string[] {
  const reasons: string[] = [];
  if ((object.kind === "article" || object.kind === "protocol") && !hasCitation(object)) {
    reasons.push("missing citation or DOI");
  }
  if (["artifact", "dataset", "result", "experiment"].includes(object.kind) && !(hasArtifactFile ?? hasArtifacts(object))) {
    reasons.push("missing artifact file");
  }
  if ((object.kind === "sample" || object.kind === "material") && !hasInventory(object)) {
    reasons.push("missing inventory identifier");
  }
  if (object.kind === "eln-sync" && !hasSyncTarget(object)) {
    reasons.push("missing external ELN target");
  }
  return reasons;
}

function hasCitation(object: ResearchObject): boolean {
  return Boolean(object.doi || object.citekey || object.citation?.doi || object.citation?.title);
}

function hasArtifacts(object: ResearchObject): boolean {
  return (object.artifacts?.length ?? 0) > 0;
}

function hasInventory(object: ResearchObject): boolean {
  if (object.identifiers?.some((id) => ["local", "accession", "url", "other"].includes(id.scheme) && id.value.trim())) return true;
  const metadata = object.metadata ?? {};
  return ["inventory_id", "sample_id", "material_id", "lot", "lot_number", "location"].some((key) => {
    const value = metadata[key];
    return typeof value === "string" ? value.trim().length > 0 : value != null;
  });
}

function hasSyncTarget(object: ResearchObject): boolean {
  if (object.source?.trim()) return true;
  if (object.links?.some((link) => /eln|sync|external/i.test(link.relation) && link.target.trim())) return true;
  const metadata = object.metadata ?? {};
  return ["eln", "elabftw", "external_url", "sync_target"].some((key) => {
    const value = metadata[key];
    return typeof value === "string" ? value.trim().length > 0 : value != null;
  });
}

function emptyRow(kind: ResearchNoteKind): NotebookEvidenceMatrixRow {
  return {
    kind,
    count: 0,
    withCitation: 0,
    withArtifacts: 0,
    withInventory: 0,
    withLinks: 0,
    ready: 0,
    gaps: 0,
  };
}

function kindRank(kind: ResearchNoteKind): number {
  const index = KIND_ORDER.indexOf(kind);
  return index >= 0 ? index : KIND_ORDER.length;
}
