import type { SangerSourceRevision } from "./plasmid/sanger-source-revision";
import { PrivateTraceDigests } from "./private-trace-digests";
import { stripPublicFragmentEvidence } from "../addons/gbrain/src/fragment-evidence-privacy.mjs";
import { readMolBioId } from "../addons/gbrain/src/molbio-identity.mjs";
import { biologicalSequenceRuns } from "../addons/gbrain/src/genbank-archive-privacy.mjs";
import { buildOperationReportNote } from "./plasmid/operation-report";
import { msaSerializedArtifacts } from "./plasmid/msa";
import { parseNewick } from "./plasmid/phylo-render";
/** Standalone saves and copies use Share's evidence, not just the open note's flag. */
import type { App, TFile } from "obsidian";
import { hasInlinePrivateTagInMarkdown } from "../addons/gbrain/src/notebook-privacy.mjs";
import { isResearchFrontmatterPrivate } from "./notebook-research";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { processEditorSafeText } from "./util/editor-safe-write";
import { extractLightweightExportFrontmatter } from "./notebook-export-discovery";
import { isAgentLedgerPath } from "./agent-write-ledger";
import { isManagedExportPath } from "./notebook-export-root";
import { privateArtifactReferences, privateEmbeddedArtifactReferences } from "./notebook-export-linked-artifacts";
import {
  BUILT_IN_PUBLIC_REFERENCE_NAMES, BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
  buildNotebookExportPublicSequenceWhitelistAsync, collectNotebookExportPrivateReferences,
  findNotebookExportPlainTextOccurrences, notebookExportLinkpathResolver,
  assertNotebookExportProjectedPayloadsPublic, neutralNotebookExportName, projectNotebookExportPrivacyText, type NotebookExportPrivateReference,
} from "./notebook-export-privacy";
import * as Obsidian from "obsidian";

export const STANDALONE_PRIVATE_OMISSION = "Left out: private names, annotations or sequence from excluded source notes.";
export const STANDALONE_PRIVATE_INCLUDED = "Private export: includes data from a private source note.";

/** A declined privacy question is a user choice, not a failed save. */
export class StandaloneExportCancelled extends Error {
  constructor() { super("Private export cancelled; no file was written or copied."); }
}

export class StandaloneExportPrivacy {
  private wholeTextOmitted = false;
  readonly notices = new Set<string>();
  readonly references: readonly NotebookExportPrivateReference[];
  readonly isPrivate: boolean;
  readonly assertCurrent: () => Promise<void>;
  readonly recordWritten: (path: string, content: string, base?: string) => void;
  constructor(references: readonly NotebookExportPrivateReference[], isPrivate = false, assertCurrent: () => Promise<void> = async () => {}, recordWritten: (path: string, content: string, base?: string) => void = () => {}) {
    this.references = references; this.isPrivate = isPrivate; this.assertCurrent = assertCurrent; this.recordWritten = recordWritten;
    if (isPrivate) this.notices.add(STANDALONE_PRIVATE_INCLUDED);
  }
  matches(value: string): boolean {
    return this.occurrences(value).length > 0;
  }
  private occurrences(value: string) {
    const scan = (text: string) => findNotebookExportPlainTextOccurrences(text, "standalone", this.references, "file-name");
    if (!this.references.length) return [];
    // Whole text and isolated lines have different Markdown contexts. Keep
    // both checks, but identical bytes in this synchronous probe need one scan.
    const lines = new Set(value.split(/\r?\n/));
    lines.delete(value);
    return [...scan(value), ...[...lines].flatMap(scan)];
  }
  /** Omit whole scientific records rather than changing bases or alignment coordinates. */
  records<T>(records: readonly T[], evidence: (record: T) => string): T[] {
    if (!this.references.length) return [...records];
    return records.filter(record => {
      if (!this.matches(evidence(record))) return true;
      this.notices.add(STANDALONE_PRIVATE_OMISSION);
      return false;
    });
  }
  /** A record's name for an export: its public parts, as Share names it. */
  name(value: string): string {
    if (!this.matches(value)) return value;
    const neutral = neutralNotebookExportName(value, this.references);
    if (!neutral || this.matches(neutral)) return this.label(value);
    this.notices.add(STANDALONE_PRIVATE_OMISSION);
    return neutral;
  }
  label(value: string): string {
    if (!this.references.length) return value;
    const project = (text: string) => projectNotebookExportPrivacyText(text, "standalone", "content", this.references, [], "file-name");
    const projected = project(value).split("\n").map(project).join("\n");
    if (projected !== value) this.notices.add(STANDALONE_PRIVATE_OMISSION);
    return projected;
  }
  /** Inspect exact emitted text, including labels that Markdown would hide. */
  text(value: string, comment = "#", options: { retainFragmentEvidence?: boolean } = {}): string {
    const original = value;
    value = stripPublicFragmentEvidence(value);
    // Keep public FASTA records and Clustal rows when one source must stay behind.
    if (/^\s*>/m.test(value) && !/^---/.test(value)) {
      value = value.split(/(?=^>)/m).filter(record => {
        if (!record.startsWith(">")) return true;
        const [name, ...lines] = record.split(/\r?\n/);
        const sequence = lines.filter(line => !/^[;#]/.test(line)).join("").replace(/[-\s]/g, "");
        return this.records([record], () => `${name}\n${sequence}`).length > 0;
      }).join("");
    } else if (/^CLUSTAL\b/i.test(value)) {
      const sequences = new Map<string, string>();
      for (const line of value.split(/\r?\n/)) {
        const row = /^(\S+)\s+([A-Za-z.*?-]+)(?:\s+\d+)?\s*$/.exec(line);
        if (row && !/^CLUSTAL$/i.test(row[1])) sequences.set(row[1], (sequences.get(row[1]) ?? "") + row[2]);
      }
      const omitted = new Set([...sequences].filter(([name, sequence]) => this.records([name], () => `${name}\n${sequence.replace(/-/g, "")}`).length === 0).map(([name]) => name));
      if (omitted.size) value = value.split(/\r?\n/).filter(line => !omitted.has(line.split(/\s/, 1)[0])).join("\n");
    }
    if (comment === "[" && this.matches(value)) {
      value = msaSerializedArtifacts({ aligned: [], guideTree: value }, this).newick;
    }
    const occurrences = this.occurrences(value);
    let projected: string;
    if (occurrences.some(match => match.biologicalSequence || !biologicalSequenceRuns(match.matchedText, undefined, 10).next().done)) {
      // A partial sequence with substituted letters would be scientifically misleading.
      // Its whole payload is withheld; projecting discarded text adds no evidence.
      projected = "";
      this.notices.add(STANDALONE_PRIVATE_OMISSION);
    } else projected = this.label(value);
    try { assertNotebookExportProjectedPayloadsPublic([{ sourcePath: "standalone", content: projected }], this.references); }
    catch { projected = ""; this.notices.add(STANDALONE_PRIVATE_OMISSION); }
    this.wholeTextOmitted = !projected.trim() && this.notices.has(STANDALONE_PRIVATE_OMISSION);
    if ((comment === "[" || !value.trim()) && !projected.trim() && this.notices.has(STANDALONE_PRIVATE_OMISSION)) {
      throw new Error(`Every row in this ${comment === "[" ? "tree" : "alignment"} is private, so there is nothing to copy.`);
    }
    if (comment === "[") parseNewick(projected);
    // The scientist's full GenBank save keeps evidence after the ordinary
    // privacy check passes unchanged. Never restore evidence over withholding.
    if (options.retainFragmentEvidence && comment === "COMMENT" && /^LOCUS\s/m.test(original)
      && /^ORIGIN\b/m.test(original) && projected === value) projected = original;
    if (!this.notices.size) return projected;
    if (/^@[^\n]*\n[^\n]*\n\+[^\n]*\n[^\n]*\s*$/.test(projected)) {
      const lines = projected.trimEnd().split("\n");
      lines[2] += ` ${[...this.notices].join(" ")}`;
      return lines.join("\n") + "\n";
    }
    const notes = [...this.notices].map(note => comment === "["
      ? `[${note.replace(/[[\]]/g, "")}]` : comment === "COMMENT"
        ? `COMMENT     ${note.match(/.{1,67}(?:\s|$)|.{1,67}/g)!.map(part => part.trim()).join("\n            ")}`
        : `${comment} ${note}`).join("\n");
    // GenBank headers precede FEATURES/ORIGIN; text in ORIGIN corrupts bases.
    return comment === "COMMENT" ? projected.replace(/^(FEATURES|ORIGIN|\/\/)/m, `${notes}\n$&`) : `${projected}\n${notes}\n`;
  }
  /** Probe a report without adding omission notices to the eventual save. */
  reportWouldBeOmitted(value: string): boolean {
    const probe = new StandaloneExportPrivacy(this.references);
    probe.text(value, ">");
    return probe.wholeTextOmitted;
  }
  svgText(value: string, omitImage = false): string {
    if (!omitImage && !this.references.length && !this.notices.size) return value;
    const source = omitImage ? '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="40" viewBox="0 0 600 40"></svg>' : value;
    const svg = new window.DOMParser().parseFromString(source, "text/html").querySelector("svg");
    if (!svg) throw new Error("Cannot read the export image.");
    if (omitImage) this.notices.add(STANDALONE_PRIVATE_OMISSION);
    this.svg(svg);
    return svg.outerHTML;
  }
  /** Screen text and attributes before serialization or rasterization; keep a visible note. */
  svg(svg: SVGSVGElement): void {
    for (const el of [svg, ...Array.from(svg.querySelectorAll("*"))]) {
      for (const attr of Array.from(el.attributes)) {
        if (this.matches(attr.value)) el.setAttribute(attr.name, this.label(attr.value));
      }
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3 && this.matches(node.textContent ?? "")) node.textContent = this.label(node.textContent ?? "");
      }
    }
    if (!this.notices.size) return;
    const box = (svg.getAttribute("viewBox") ?? `0 0 ${svg.getAttribute("width")} ${svg.getAttribute("height")}`).split(/[ ,]+/).map(Number);
    const [x, y, width, height] = box;
    if (![x, y, width, height].every(Number.isFinite)) throw new Error("Cannot size the export privacy notice.");
    const extra = this.notices.size * 18 + 8;
    svg.setAttribute("viewBox", `${x} ${y} ${width} ${height + extra}`);
    svg.setAttribute("height", String(Number(svg.getAttribute("height") ?? height) + extra));
    let line = 0;
    for (const notice of this.notices) {
      const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
      text.setAttribute("x", String(x + 6)); text.setAttribute("y", String(y + height + 16 + line++ * 18));
      text.setAttribute("font-size", String(Math.min(11, (width - 12) / (notice.length * 0.62))));
      text.setAttribute("font-family", "sans-serif"); text.setAttribute("fill", "#666666");
      text.textContent = notice; svg.appendChild(text);
    }
  }
}

function hasPrivateCachedInlineTag(app: App, file: TFile): boolean {
  const cachedTags = app.metadataCache?.getFileCache?.(file)?.tags;
  if (!Array.isArray(cachedTags) || cachedTags.length === 0) return false;
  const tagStrings: string[] = [];
  for (const entry of cachedTags) {
    const raw = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && typeof (entry as { tag?: unknown }).tag === "string"
        ? (entry as { tag: string }).tag
        : "";
    if (!raw) continue;
    const clean = raw.trim().replace(/^#/, "").toLowerCase();
    if (!clean) continue;
    if (clean === "private" || clean.startsWith("private/")) return true;
    tagStrings.push(raw);
  }
  return tagStrings.length > 0 && isResearchFrontmatterPrivate({ tags: tagStrings });
}

function isStandaloneMetadataPrivate(fm: Record<string, unknown>, source: string, app: App, file: TFile): boolean {
  if (isResearchFrontmatterPrivate(fm) || isResearchFrontmatterPrivate(extractLightweightExportFrontmatter(source))) {
    return true;
  }
  if (Object.hasOwn(fm, "tag") && isResearchFrontmatterPrivate({ tags: fm.tag })) {
    return true;
  }
  for (const [key, value] of Object.entries(fm)) {
    const lower = key.trim().toLowerCase();
    if (lower === "visibility" || lower === "molbio_private" || lower === "molbio-private") {
      if (isResearchFrontmatterPrivate({ privacy: value })) return true;
    }
  }
  return hasInlinePrivateTagInMarkdown(source) || hasPrivateCachedInlineTag(app, file);
}

/** A fresh, authoritative vault snapshot for each user export action. */
export async function captureStandaloneExportPrivacy(
  app: App,
  sourcePaths: readonly string[] = [],
  knownPrivate = false,
  loadedSources: readonly SangerSourceRevision[] = [],
): Promise<StandaloneExportPrivacy> {
  // Normalize host listings at both boundaries: a binary sidecar is not
  // Markdown evidence, even when a headless adapter returns every TFile.
  const markdownFiles = () => (app.vault.getMarkdownFiles?.() ?? app.vault.getFiles?.() ?? [])
    .filter(file => /\.md$/i.test(file.path));
  const files = markdownFiles();
  const byPath = new Map(files.map(file => [file.path, file]));
  for (const path of sourcePaths) {
    const file = app.vault.getAbstractFileByPath?.(path);
    if (file) { if (/\.md$/i.test(path)) byPath.set(path, file as TFile); }
    else if (typeof (app.vault as Partial<App["vault"]>).getMarkdownFiles === "function") throw new Error("The export source is unavailable; reopen its note and try again.");
  }
  const contents = new Map<string, string>();
  let tainted = false;
  const refs: NotebookExportPrivateReference[] = [];
  const traceReferences: NotebookExportPrivateReference[] = [];
  const publicNotes: Array<{ path: string; content: string }> = [];
  const artifacts: ReturnType<typeof privateArtifactReferences> = [];
  const resolve = notebookExportLinkpathResolver(app.metadataCache);
  let sourcePrivate = knownPrivate;
  const STANDALONE_PRIVACY_READ_BATCH = 64;
  const allFiles = Array.from(byPath.values());
  const allVaultFiles = app.vault.getFiles?.() ?? [];
  for (let offset = 0; offset < allFiles.length; offset += STANDALONE_PRIVACY_READ_BATCH) {
    const batch = allFiles.slice(offset, offset + STANDALONE_PRIVACY_READ_BATCH);
    const batchSources = await Promise.all(
      batch.map((file) => (isAgentLedgerPath(file.path, "ledger") ? Promise.resolve<string | null>(null) : app.vault.read(file))),
    );
    for (let i = 0; i < batch.length; i++) {
      const file = batch[i];
      if (isAgentLedgerPath(file.path, "ledger")) {
        refs.push({ path: file.path, privateText: "" });
        sourcePrivate ||= sourcePaths.includes(file.path);
        continue;
      }
      // Earlier packages are not independent sequence/prose evidence. Their
      // explicit private artifact owners still apply, including after a failed save.
      const ownershipOnly = isManagedExportPath(file.path) && !sourcePaths.includes(file.path);
      const source = batchSources[i] as string;
      contents.set(file.path, source);
      const captured = parseSourceFrontmatter(source);
      if (captured.present && !captured.frontmatter) throw new Error(`Cannot check export privacy: open "${file.path}" and fix or delete its unreadable frontmatter, then export again.`);
      const fm = captured.frontmatter ?? {};
      const restricted = Object.fromEntries(["artifacts", "molbio-artifacts"].map(key => [key,
        (Array.isArray(fm[key]) ? fm[key] : fm[key] == null ? [] : [fm[key]]).filter(entry =>
          entry && typeof entry === "object" && isResearchFrontmatterPrivate(entry as Record<string, unknown>))]));
      artifacts.push(...privateArtifactReferences(restricted, file.path));
      if (ownershipOnly) {
        if (isStandaloneMetadataPrivate(fm, source, app, file)) {
          artifacts.push(...privateArtifactReferences(fm, file.path));
          traceReferences.push({ path: file.path, privateText: source });
        }
        continue;
      }
      if (isStandaloneMetadataPrivate(fm, source, app, file)) {
        sourcePrivate ||= sourcePaths.includes(file.path);
        refs.push({ path: file.path, privateText: source,
          id: readMolBioId(fm) ?? undefined,
          title: typeof fm.title === "string" ? fm.title : typeof fm.name === "string" ? fm.name : undefined,
          aliases: Array.isArray(fm.aliases) ? fm.aliases.filter((v): v is string => typeof v === "string")
            : typeof fm.aliases === "string" ? fm.aliases.split(/[,;\n]+/) : undefined });
        artifacts.push(...privateArtifactReferences(fm, file.path), ...privateEmbeddedArtifactReferences(file.path, source, resolve, allVaultFiles));
      } else if (!sourcePaths.includes(file.path)) publicNotes.push({ path: file.path, content: source });
    }
  }
  const references = collectNotebookExportPrivateReferences([], [], refs, undefined, artifacts);
  sourcePrivate ||= references.some(reference => sourcePaths.includes(reference.path));
  const traceFiles = (app.vault.getFiles?.() ?? []).filter(file => !/\.md$/i.test(file.path));
  const outgoing = new Set(sourcePaths.filter(path => !/\.md$/i.test(path)));
  for (const path of sourcePaths) for (const artifact of privateEmbeddedArtifactReferences(path, contents.get(path) ?? "", resolve, traceFiles)) {
    if (artifact.path) outgoing.add(artifact.path);
  }
  // Existing path ownership already requires consent; compare unclassified inputs by bytes.
  if (!sourcePrivate && (outgoing.size || loadedSources.length)) {
    const traces = await new PrivateTraceDigests([...refs, ...traceReferences], artifacts, traceFiles, resolve).build(file => app.vault.readBinary(file));
    for (const source of loadedSources) if (source.kind === "binary" && await traces.matchesRevision(source.revision, source.size)) sourcePrivate = true;
    for (const file of traceFiles) if (outgoing.has(file.path) && await traces.matchesFile(file, file => app.vault.readBinary(file))) sourcePrivate = true;
  }
  const whitelist = await buildNotebookExportPublicSequenceWhitelistAsync(BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
    publicNotes, refs.flatMap(ref => ref.privateText ? [ref.privateText] : []));
  for (const ref of references) { ref.publicSequenceWhitelist = whitelist; ref.publicIdentityWhitelist = BUILT_IN_PUBLIC_REFERENCE_NAMES; }
  const changed = () => {
    tainted = true;
    throw new Error("Export privacy changed; reopen the export and review it again.");
  };
  const assertCurrent = async () => {
    if (tainted) changed();
    const currentFiles = markdownFiles();
    const paths = new Set(currentFiles.filter(file => !isAgentLedgerPath(file.path, "ledger")).map(file => file.path));
    for (const path of sourcePaths) if (/\.md$/i.test(path) && !isAgentLedgerPath(path, "ledger") && app.vault.getAbstractFileByPath?.(path)) paths.add(path);
    if (paths.size !== contents.size || [...paths].some(path => !contents.has(path))) changed();
    const contentEntries = Array.from(contents.entries());
    for (let offset = 0; offset < contentEntries.length; offset += STANDALONE_PRIVACY_READ_BATCH) {
      const batch = contentEntries.slice(offset, offset + STANDALONE_PRIVACY_READ_BATCH);
      const matches = await Promise.all(batch.map(async ([path, content]) => {
        const file = app.vault.getAbstractFileByPath?.(path) ?? byPath.get(path);
        if (!file) return false;
        return await app.vault.read(file as TFile) === content;
      }));
      if (matches.some((ok) => !ok)) changed();
    }
    if (tainted) changed();
  };
  return new StandaloneExportPrivacy(references, sourcePrivate, assertCurrent, (path, content, base) => {
    // Non-Markdown outputs and the ledger are outside the privacy snapshot.
    if (tainted || !/\.md$/i.test(path) || isAgentLedgerPath(path, "ledger")) return;
    // Unseen base text invalidates this action's references and whitelist.
    // Neither later acknowledgments nor restoring old bytes can revive it.
    if (base !== undefined && contents.get(path) !== base) { tainted = true; return; }
    if (typeof (app.vault as Partial<App["vault"]>).getMarkdownFiles === "function"
      || typeof (app.vault as Partial<App["vault"]>).getFiles === "function") contents.set(path, content);
  });
}

/** What the private-data question says. Every export uses the default; saving an alignment note in the vault asks its own question. */
export interface PrivateExportPrompt { title: string; body: string; confirm: string }

const PRIVATE_EXPORT_PROMPT: PrivateExportPrompt = {
  title: "Export private data",
  body: "This source is private. The saved or copied export will include its private data. Keep the export private and review it before sharing.",
  confirm: "Include private data",
};

/** Saving an MSA report note in the vault: the note is saved as private, not exported. */
export const MSA_VAULT_SAVE_PRIVATE_PROMPT: PrivateExportPrompt = {
  title: "Save private alignment",
  body: "This alignment includes a private sequence. Save it as private?",
  confirm: "Save as private",
};

export async function prepareStandaloneExport(app: App, sourcePaths: readonly string[] = [], knownPrivate = false, captured?: StandaloneExportPrivacy, prompt: PrivateExportPrompt = PRIVATE_EXPORT_PROMPT, loadedSources: readonly SangerSourceRevision[] = []): Promise<StandaloneExportPrivacy> {
  const privacy = captured ?? await captureStandaloneExportPrivacy(app, sourcePaths, knownPrivate, loadedSources);
  if (!privacy.isPrivate) return privacy;
  if (!await confirmPrivateExport(app, prompt)) {
    throw new StandaloneExportCancelled();
  }
  return new StandaloneExportPrivacy([], true, privacy.assertCurrent, privacy.recordWritten);
}

/** Ask before an omission-only report can create any files. Retain the snapshot. */
export async function prepareStandaloneReportSave(app: App, privacy: StandaloneExportPrivacy, report: string, reportDescription?: string): Promise<StandaloneExportPrivacy> {
  if (privacy.isPrivate || !privacy.reportWouldBeOmitted(report)) return privacy;
  return prepareStandaloneExport(app, [], true,
    new StandaloneExportPrivacy(privacy.references, true, privacy.assertCurrent, privacy.recordWritten), {
      title: "Save private report",
      body: reportDescription
        ? `${reportDescription} records what you exported. It repeats names or sequence found in a private note, so it must be saved as private. Save this report as private?`
        : "This report would be left out because it shares names or sequence with a private note. Save it as private?",
      confirm: "Save as private",
    });
}

export async function copyStandaloneExport(app: App, content: string | ((privacy: StandaloneExportPrivacy) => string), sourcePaths: readonly string[] = [], knownPrivate = false, comment = ";", loadedSources: readonly SangerSourceRevision[] = [], assertSourceCurrent?: () => Promise<void>): Promise<void> {
  const privacy = await prepareStandaloneExport(app, sourcePaths, knownPrivate, undefined, undefined, loadedSources);
  const projected = privacy.text(typeof content === "function" ? content(privacy) : content, comment);
  await privacy.assertCurrent();
  await assertSourceCurrent?.();
  await navigator.clipboard.writeText(projected);
}

function confirmPrivateExport(app: App, prompt: PrivateExportPrompt): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new Obsidian.Modal(app);
    let settled = false;
    const finish = (included: boolean) => { if (!settled) { settled = true; resolve(included); } modal.close(); };
    modal.titleEl.setText(prompt.title);
    modal.onOpen = () => {
      modal.contentEl.addClass("molbio-confirm-modal");
      modal.contentEl.createEl("p", { text: prompt.body });
      const buttons = modal.contentEl.createDiv({ cls: "molbio-modal-footer" });
      buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => finish(false));
      buttons.createEl("button", { text: prompt.confirm, cls: "mod-cta" }).addEventListener("click", () => finish(true));
    };
    modal.onClose = () => { if (!settled) { settled = true; resolve(false); } };
    modal.open();
  });
}

export function standaloneReportPath(app: App, path: string, isReserved?: (reportPath: string) => boolean) {
  let report = `${path}.report.md`, suffix = 1;
  while (app.vault.getAbstractFileByPath(report) || isReserved?.(report)) report = `${path}.${++suffix}.report.md`;
  return report;
}

/** Persist ownership for formats without frontmatter, so a later Share sees the same policy. */
export async function recordStandalonePrivateExport(app: App, path: string, privacy: StandaloneExportPrivacy, sourcePaths: readonly string[] = [], reportPath?: string): Promise<{ file: TFile; content: string } | undefined> {
  if (!privacy.isPrivate) return;
  reportPath ??= standaloneReportPath(app, path);
  const content = buildOperationReportNote({
    operationName: "standalone-export", title: "Private export", status: "succeeded", by: "user",
    summary: STANDALONE_PRIVATE_INCLUDED, isPrivate: true, sourceNotePaths: [...sourcePaths],
    artifacts: [{ path, label: "Private export", private: true }],
  });
  const file = await app.vault.create(reportPath, content);
  privacy.recordWritten(reportPath, content);
  return { file, content };
}

export interface PrivateWriteOwner {
  privacy?: StandaloneExportPrivacy;
  sourcePaths?: readonly string[];
  reportPath?: string;
  /** An existing report format, or the content itself when it carries privacy atomically. */
  file?: { path: string; content: string };
}

/** The only standalone vault publisher: ownership succeeds before any payload write.
 * Never roll ownership back on failure: a write may have landed before throwing.
 * An explicit report can own several sidecars; retries verify its exact bytes.
 */
export async function writeWithPrivateOwnership(
  app: App,
  owner: PrivateWriteOwner,
  payload: { path: string; content: string | ArrayBuffer },
  options: {
    reuseExisting?: boolean;
    overwrite?: { file: TFile; transform: (current: string) => string; checkRelatedFile?: () => void };
    beforeContent?: () => void | Promise<void>;
    onContentWrite?: () => void;
    onOwnerWritten?: (file: TFile, content: string) => void;
  } = {},
): Promise<TFile> {
  const { privacy } = owner;
  const create = async (path: string, content: string | ArrayBuffer): Promise<TFile> => {
    const existing = options.reuseExisting && app.vault.getAbstractFileByPath(path);
    if (existing) {
      if (typeof content === "string" && await app.vault.read(existing as TFile) === content) return existing as TFile;
      throw new Error(`${path} already exists with other content. Move or rename it, then save again.`);
    }
    return typeof content === "string" ? app.vault.create(path, content) : app.vault.createBinary(path, content);
  };
  if (owner.file || privacy?.isPrivate) await privacy?.assertCurrent();
  if (owner.file) {
    if (privacy?.isPrivate) {
      const fm = parseSourceFrontmatter(owner.file.content).frontmatter ?? {};
      if (!isResearchFrontmatterPrivate(fm)) throw new Error("Private export ownership must be marked private.");
      if (owner.file.path !== payload.path && !privateArtifactReferences(fm, owner.file.path).some(ref => ref.path === payload.path)) {
        throw new Error("Private export ownership must name its content path.");
      }
    }
    if (owner.file.path === payload.path && owner.file.content !== payload.content) throw new Error("Export ownership and content disagree.");
    if (owner.file.path === payload.path) {
      if (options.beforeContent) {
        await options.beforeContent();
        await privacy?.assertCurrent();
      }
      options.onContentWrite?.();
    }
    const file = await create(owner.file.path, owner.file.content);
    privacy?.recordWritten(owner.file.path, owner.file.content);
    options.onOwnerWritten?.(file, owner.file.content);
    if (owner.file.path === payload.path) return file;
  } else if (privacy?.isPrivate) {
    const written = await recordStandalonePrivateExport(app, payload.path, privacy, owner.sourcePaths, owner.reportPath);
    if (!written) throw new Error("Private export ownership was not created.");
    options.onOwnerWritten?.(written.file, written.content);
  }
  if (options.beforeContent) await options.beforeContent();
  await privacy?.assertCurrent();
  options.onContentWrite?.();
  let file: TFile;
  let written = payload.content;
  let base: string | undefined;
  if (options.overwrite) {
    if (typeof payload.content !== "string") throw new Error("Binary exports cannot overwrite a text file.");
    file = options.overwrite.file;
    const { transform, checkRelatedFile } = options.overwrite;
    written = await processEditorSafeText(app, file, payload.path, current => {
      base = current;
      return transform(current);
    }, checkRelatedFile);
  } else file = await create(payload.path, payload.content);
  if (typeof written === "string") privacy?.recordWritten(payload.path, written, base);
  return file;
}
