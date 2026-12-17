import { TFile, type App } from "obsidian";
import { BUILT_AGAINST_KEYS } from "../../molbio-relation-keys";
import { atomicProcessVaultText, AtomicVaultTextConflictError, parseSourceFrontmatter } from "../../util/source-frontmatter";
import { isAlias, isMap, isScalar, parseDocument } from "../../plasmid/yaml-browser";
import { notify } from "../../util/notify";
import { parseNoteForSequences, templateReferenceFromIndexedSequence } from "../../plasmid/vault-sequence-index";
import { sangerScientificHash, computeSavedSangerReviewEvidenceHash, computeSangerReviewedReferenceFingerprint, computeSangerVerificationEvidenceHash,
  SANGER_MSA_REVIEW_EVIDENCE_VERSION } from "../../plasmid/sanger-msa";
import { msaReviewForBlock, readFlatMsaSnapshot, readMolBioFrontmatterFromSource, renameDirectReviewSource } from "../../vault-metadata";
import { computeVaultRevision } from "../../vault-revision";
import { captureSangerSourceRevision, type SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import { buildSangerMSADocument, sangerReviewBlocks } from "./sanger-msa-document";
import { alignAllReadsAsync, type AlignAllReadsAsyncOptions } from "./sanger-msa-aligner";
import { assertSangerSourceRevisions, assertSangerSourceRevisionStats } from "./sanger-source-revisions";
import { getMolBioPlugin } from "../../plugin-id";

const PREFIX = "molbio-msa-review-";
type Edit = { start: number; end: number; value: string };
class UnsupportedReferenceEdit extends Error {}

/** Only a complete, single-line block-mapping value is safe to replace. */
function scalarEdit(source: string, node: unknown, value: string, offset: (position: number) => number, edits: Edit[], pathValue = true): void {
  if (!isScalar(node) || !node.range) throw new UnsupportedReferenceEdit();
  if (node.value === value) return;
  if (node.anchor || !["PLAIN", "QUOTE_SINGLE", "QUOTE_DOUBLE"].includes(node.type ?? "")) throw new UnsupportedReferenceEdit();
  const start = offset(node.range[0]), end = offset(node.range[1]);
  const previous = source.slice(start, end);
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const newline = source.indexOf("\n", end);
  if (/[\r\n]/.test(previous)
    || !/^[ \t]*[\w-]+:[ \t]+$/.test(source.slice(lineStart, start))
    || !/^[ \t]*\r?$/.test(source.slice(end, newline < 0 ? source.length : newline))) {
    throw new UnsupportedReferenceEdit();
  }
  let encoded = JSON.stringify(value);
  if (node.type === "QUOTE_SINGLE" && !/[\r\n]/.test(value)) encoded = `'${value.replace(/'/g, "''")}'`;
  else if (node.type === "PLAIN" && !/[\r\n]/.test(value) && (!pathValue || !/[,:#[\]{}'"]/.test(value))) {
    const plain = parseDocument(value);
    if (!plain.errors.length && isScalar(plain.contents) && plain.contents.value === value) encoded = value;
  }
  edits.push({ start, end, value: encoded });
}

/** Check every Markdown editor, including inactive tabs and split views. */
export function hasDirtyReferenceEditor(app: App, note: TFile, source: string): boolean {
  return (app.workspace?.getLeavesOfType?.("markdown") ?? []).some(leaf => {
    const view = leaf.view as unknown as { file?: TFile; editor?: { getValue(): string } };
    return view.file?.path === note.path && !!view.editor && view.editor.getValue() !== source;
  });
}

type ReferenceRename = {
  reference: TFile; oldPath: string; newPath: string; beforeReference: string; afterReference: string;
};
type PendingRename = { capture: () => Promise<ReferenceRename>; resolve: () => void; reject: (error: unknown) => void };
const renameQueues = new WeakMap<App, { pending: PendingRename[]; running: boolean }>();

/** Collect synchronous folder-child events and serialize all subsequent batches. */
export function queueSangerReferenceRename(app: App, capture: () => Promise<ReferenceRename>): Promise<void> {
  let queue = renameQueues.get(app);
  if (!queue) { queue = { pending: [], running: false }; renameQueues.set(app, queue); }
  const current = queue;
  const result = new Promise<void>((resolve, reject) => current.pending.push({ capture, resolve, reject }));
  if (!current.running) {
    current.running = true;
    setTimeout(() => { void (async () => {
      while (current.pending.length) {
        const batch = current.pending.splice(0);
        try {
          const changes: ReferenceRename[] = [];
          for (const item of batch) changes.push(await item.capture());
          await followSangerReferenceRenames(app, changes);
          for (const item of batch) item.resolve();
        } catch (error) { for (const item of batch) item.reject(error); }
      }
      current.running = false;
    })(); }, 0);
  }
  return result;
}

/** Resolve the pre-rename reference without rebinding any other source or read. */
function previousReferenceApp(app: App, reference: TFile, oldPath: string, source: string): App {
  const old = Object.assign(Object.create(Object.getPrototypeOf(reference)), reference, {
    path: oldPath, name: oldPath.split("/").pop()!, basename: oldPath.split("/").pop()!.replace(/\.md$/i, ""),
    stat: { ...reference.stat, size: Buffer.byteLength(source) },
  }) as TFile;
  const overrides = {
    getAbstractFileByPath: (path: string) => path === oldPath ? old : app.vault.getAbstractFileByPath(path),
    getMarkdownFiles: () => app.vault.getMarkdownFiles().map(file => file === reference ? old : file),
    read: (file: TFile) => file === old ? Promise.resolve(source) : app.vault.read(file),
  };
  const vault = new Proxy(app.vault, { get: (target, key) => key in overrides
    ? overrides[key as keyof typeof overrides] : Reflect.get(target, key) });
  return new Proxy(app, { get: (target, key) => key === "vault" ? vault : Reflect.get(target, key) });
}

/**
 * Called by the global rename handler, including for closed review notes and
 * moves/undo. before/after are the exact sources around its existing plasmid
 * identity sync; no scientific inputs are inferred from an old saved verdict.
 */
export async function followSangerReferenceRename(
  app: App, reference: TFile, oldPath: string, newPath: string,
  beforeReference: string, afterReference: string,
): Promise<void> {
  return queueSangerReferenceRename(app, async () => ({ reference, oldPath, newPath, beforeReference, afterReference }));
}

async function followSangerReferenceRenames(app: App, changes: ReferenceRename[]): Promise<void> {
  const renames = changes.filter(({ oldPath, newPath }) => oldPath !== newPath && /\.md$/i.test(oldPath) && /\.md$/i.test(newPath))
    .map(change => ({ ...change,
      referenceId: readMolBioFrontmatterFromSource(change.beforeReference).molbioId,
      beforeRevision: computeVaultRevision(change.beforeReference),
      beforeEntries: parseNoteForSequences(change.beforeReference, change.oldPath),
      afterEntries: parseNoteForSequences(change.afterReference, change.newPath),
      revision: captureSangerSourceRevision(change.newPath, change.afterReference, { ...change.reference.stat }),
    }));
  if (!renames.length) return;
  const oldApp = renames.reduce((previous, change) => previousReferenceApp(previous, change.reference, change.oldPath, change.beforeReference), app);
  const assertReference = (): void => {
    for (const { reference, oldPath, newPath } of renames) {
      if (reference.path !== newPath || app.vault.getAbstractFileByPath(newPath) !== reference
        || app.vault.getAbstractFileByPath(oldPath)) throw new AtomicVaultTextConflictError(newPath);
    }
  };
  // Snapshot the note inventory before the first asynchronous scan.
  for (const note of app.vault.getMarkdownFiles()) {
    const notePath = note.path;
    try {
      const source = await app.vault.read(note);
      if (hasDirtyReferenceEditor(app, note, source)) continue;
      const blocks = sangerReviewBlocks(source);
      const direct = source.includes("molbio-verification-") ? readMolBioFrontmatterFromSource(source).verification : null;
      // A standalone review can name a different file as its verified reference.
      // Only follow the event for the captured identity or the exact reviewed source.
      const directRenames = direct?.reviewedSources ? renames.filter(change =>
        direct.reviewedSources!.some(item => item.kind === "text" && item.path === change.oldPath
          && (direct.referenceId ? direct.referenceId === change.referenceId : item.revision === change.beforeRevision))) : [];
      if (!blocks.length && !directRenames.length) continue;
      const edits: Edit[] = [];
      const dependencies: SangerSourceRevision[] = directRenames.map(change => change.revision);
      const fm = parseSourceFrontmatter(source).frontmatter;
      const frontmatter = source.match(/^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
      const fmDocument = frontmatter ? parseDocument(frontmatter[1], { uniqueKeys: true }) : null;
      // Merge-owned properties have no independent source value to patch.
      if (fmDocument && isMap(fmDocument.contents) && fmDocument.contents.has("<<")) continue;
      const fmOffset = frontmatter ? source.indexOf("\n") + 1 : 0;
      const editFrontmatter = (key: string, value: string): void => {
        if (fmDocument && !fmDocument.errors.length) {
          if (!isMap(fmDocument.contents) || fmDocument.contents.flow || fmDocument.contents.anchor) throw new UnsupportedReferenceEdit();
          scalarEdit(source, fmDocument.get(key, true), value, n => fmOffset + n, edits,
            key !== `${PREFIX}evidence-hash` && key !== `${PREFIX}reference-fingerprint`);
        }
      };
      const lines = source.split("\n");
      const lineOffsets: number[] = [];
      let offset = 0;
      for (const line of lines) { lineOffsets.push(offset); offset += line.length + 1; }
      for (const block of blocks) {
        const document = parseDocument(block.body, { uniqueKeys: true });
        if (document.errors.length) continue;
        const template = document.get("template", true), path = document.getIn(["templateReference", "path"], true);
        const valueOf = (node: unknown): unknown => {
          const resolved = isAlias(node) ? node.resolve(document) : node;
          return isScalar(resolved) ? resolved.value : undefined;
        };
        const rename = renames.find(({ oldPath }) => valueOf(path) === oldPath
          || (valueOf(template) === oldPath && !document.has("templateSource")));
        if (!rename) continue;
        const { oldPath, newPath, beforeEntries, afterEntries } = rename;
        dependencies.push(rename.revision);
        const bound = valueOf(path) === oldPath;
        // Inline templates and reads are not plain reference paths.
        const legacy = valueOf(template) === oldPath && !document.has("templateSource");
        if (!bound && !legacy) continue;
        const binding = document.get("templateReference", true);
        if (!isMap(document.contents) || document.contents.flow || document.contents.anchor
          || (document.has("templateReference") && (!isMap(binding) || binding.flow || binding.anchor || binding.has("<<")))) {
          throw new UnsupportedReferenceEdit();
        }
        const bodyLines = block.body.split("\n");
        const position = (index: number): number => {
          const prefix = block.body.slice(0, index).split("\n");
          const row = prefix.length - 1, column = prefix[row].length;
          const raw = lines[block.lineStart + 1 + row].replace(/\r$/, "");
          return lineOffsets[block.lineStart + 1 + row] + raw.length - bodyLines[row].length + column;
        };
        if (valueOf(template) === oldPath) scalarEdit(source, template, newPath, position, edits);
        if (bound) scalarEdit(source, path, newPath, position, edits);
        // A generated plasmid without an explicit id uses its name as its
        // block identity. Carry only the identity changed by the rename sync.
        const identity = beforeEntries.findIndex(entry => entry.source === document.getIn(["templateReference", "source"])
          && entry.blockId === document.getIn(["templateReference", "blockId"])
          && entry.recordIndex === document.getIn(["templateReference", "recordIndex"]));
        const nextEntry = afterEntries[identity];
        if (bound && identity >= 0 && nextEntry && typeof nextEntry.blockId === "string" && nextEntry.source === beforeEntries[identity].source
          && nextEntry.sequence === beforeEntries[identity].sequence && nextEntry.topology === beforeEntries[identity].topology) {
          scalarEdit(source, document.getIn(["templateReference", "blockId"], true), nextEntry.blockId, position, edits);
        }
        // Paths and display names participate in both saved fingerprints.
        // Carry them forward only after proving the OLD full evidence still
        // matches. A rename must never certify changed DNA/reads/review state.
        const record = fm && msaReviewForBlock(fm, block.blockId, blocks.length > 1);
        const snapshot = record && readFlatMsaSnapshot(record);
        if (snapshot?.evidenceVersion !== SANGER_MSA_REVIEW_EVIDENCE_VERSION
          || !snapshot.evidenceHash) continue;
        const scientificHash = /^(fnv1a64:[0-9a-f]{16}):[0-9a-f]{16}$/.exec(snapshot.evidenceHash)?.[1];
        if (!scientificHash || computeSavedSangerReviewEvidenceHash(scientificHash, snapshot) !== snapshot.evidenceHash) continue;
        const result = await buildSangerMSADocument(block.body, oldApp);
        if (!result.ok) continue;
        const doc = result.doc;
        if ((snapshot.blockId && snapshot.blockId !== block.blockId) || doc.template.sourcePath !== oldPath) continue;
        type AlignmentHost = { alignmentClient?: AlignAllReadsAsyncOptions["worker"] };
        const worker = getMolBioPlugin((app as App & {
          plugins?: { plugins?: Record<string, AlignmentHost> };
        }).plugins?.plugins)?.alignmentClient;
        await alignAllReadsAsync(doc, { worker });
        if (scientificHash !== sangerScientificHash(doc, snapshot)
          || snapshot.reviewedReferenceFingerprint !== computeSangerReviewedReferenceFingerprint(doc.template)) continue;
        const entry = afterEntries.find(entry => entry.sourceLineNo === beforeEntries.find(old =>
          old.blockId === doc.template.sourceReference?.blockId && old.recordIndex === doc.template.sourceReference?.recordIndex)?.sourceLineNo
          && entry.recordIndex === doc.template.sourceReference?.recordIndex);
        if (!entry || entry.sequence !== doc.template.sequence || entry.topology !== doc.template.topology) continue;
        dependencies.push(...doc.reads.flatMap(read => read.sourceRevision ? [read.sourceRevision] : []));
        doc.template = { ...doc.template, name: entry.name, sourcePath: newPath, sourceReference: templateReferenceFromIndexedSequence(entry) };
        const reviewedReferenceFingerprint = computeSangerReviewedReferenceFingerprint(doc.template);
        // The same proven evidence, with only the controlled reference identity
        // changed. Rebind every moved source, including the review note itself.
        const rebound = { ...snapshot, reviewedReferenceFingerprint,
          reviewedSources: snapshot.reviewedSources?.map(source => ({ ...source,
            path: renames.find(rename => rename.oldPath === source.path)?.newPath ?? source.path,
          })),
        };
        const idKey = record === fm ? PREFIX + "block-id" : Object.keys(fm ?? {}).find(key =>
          /^molbio-msa-review-block-\d+-block-id$/.test(key) && fm![key] === snapshot.blockId);
        if (!idKey) continue;
        const prefix = idKey.slice(0, -"block-id".length);
        editFrontmatter(prefix + "evidence-hash", computeSangerVerificationEvidenceHash(doc, rebound));
        editFrontmatter(prefix + "reference-fingerprint", reviewedReferenceFingerprint);
      }
      for (const { oldPath, newPath, revision } of blocks.length ? renames : []) {
        for (const key of BUILT_AGAINST_KEYS) if (fm?.[key] === oldPath) {
          editFrontmatter(key, newPath); dependencies.push(revision);
        }
        // Keep the captured reference source out of the "read changed" checks.
        for (const key of Object.keys(fm ?? {})) {
          if (/^molbio-msa-review-(?:block-\d+-)?(?:source-\d+|reference)-path$/.test(key) && fm![key] === oldPath) {
            editFrontmatter(key, newPath); dependencies.push(revision);
          }
        }
      }
      let next = source;
      // A batch may move several paths. Patch each metadata token once.
      const unique = new Map(edits.map(edit => [edit.start, edit]));
      for (const edit of [...unique.values()].sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.value + next.slice(edit.end);
      for (const { oldPath, newPath } of directRenames) next = renameDirectReviewSource(next, "text", oldPath, newPath);
      if (next === source) continue;
      // Earlier review writes in this folder batch must not invalidate later,
      // independent reviews. Guard only the sources this note actually uses.
      const sources = dependencies;
      assertReference();
      await assertSangerSourceRevisions(app, sources);
      const assertWritable = (): void => {
        assertReference();
        if (note.path !== notePath || app.vault.getAbstractFileByPath(notePath) !== note) throw new AtomicVaultTextConflictError(notePath);
        if (hasDirtyReferenceEditor(app, note, source)) throw new UnsupportedReferenceEdit();
        assertSangerSourceRevisionStats(app, sources);
      };
      await atomicProcessVaultText(app, note, current => {
        assertWritable();
        if (current !== source) throw new AtomicVaultTextConflictError(notePath);
        return next;
      }, { beforeCommit: assertWritable });
    } catch (error) {
      if (error instanceof UnsupportedReferenceEdit) continue;
      if (error instanceof AtomicVaultTextConflictError) notify.warn(`${notePath} changed on disk. Reopen the alignment and choose its reference again.`);
      else notify.error(`Updating the Sanger reference in ${notePath}`, error);
    }
  }
}
