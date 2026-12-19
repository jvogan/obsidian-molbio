import { renameDirectReviewSource } from "../../vault-metadata";
import { type App, type TFile } from "obsidian";
import { isMap, isScalar, isSeq, parseDocument } from "../../plasmid/yaml-browser";
import { atomicProcessVaultText, AtomicVaultTextConflictError } from "../../util/source-frontmatter";
import { notify } from "../../util/notify";
import { extractWorkbenchMsaBlockSlices } from "../molecular-workbench-msa-block-parser";
import { queueSangerReferenceRename } from "./sanger-reference-rename";

type TraceRename = { reference: TFile; oldPath: string; newPath: string };
type PathRename = Pick<TraceRename, "oldPath" | "newPath">;
const pending = new WeakMap<App, { changes: TraceRename[]; result: Promise<void> }>();
const carryover = new WeakMap<App, { steps: TraceRename[]; batchStarts: Map<TFile, Set<string>> }>();

/** Patch only the complete block scalars emitted by the Builder, retaining all other bytes. */
export function rewriteSangerTracePaths(source: string, changes: readonly PathRename[]): string {
  const byOldPath = new Map<string, string>();
  for (const change of changes) byOldPath.set(change.oldPath, change.newPath);
  if (byOldPath.size === 0) return source;
  const lines = source.split("\n"), offsets: number[] = [];
  let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
  const edits: Array<{ start: number; end: number; value: string }> = [];
  const visitScalar = (
    block: ReturnType<typeof extractWorkbenchMsaBlockSlices>[number],
    bodyLines: readonly string[],
    node: unknown,
    prefixPattern: RegExp,
  ): void => {
    if (!isScalar(node) || typeof node.value !== "string" || !node.range || node.anchor || node.tag
      || !["PLAIN", "QUOTE_SINGLE", "QUOTE_DOUBLE"].includes(node.type ?? "")) return;
    const value = byOldPath.get(node.value);
    if (value === undefined || value === node.value) return;
    const before = block.body.slice(0, node.range[0]).split("\n");
    const row = before.length - 1, column = before[row].length;
    const raw = lines[block.lineStart + 1 + row].replace(/\r$/, "");
    const start = offsets[block.lineStart + 1 + row] + raw.length - bodyLines[row].length + column;
    const end = start + node.range[1] - node.range[0];
    const lineStart = source.lastIndexOf("\n", start - 1) + 1, newline = source.indexOf("\n", end);
    if (/[\r\n]/.test(source.slice(start, end))
      || !prefixPattern.test(source.slice(lineStart, start))
      || !/^[ \t]*\r?$/.test(source.slice(end, newline < 0 ? source.length : newline))) return;
    let encoded = JSON.stringify(value);
    if (node.type === "QUOTE_SINGLE" && !/[\r\n]/.test(value)) encoded = `'${value.replace(/'/g, "''")}'`;
    else if (node.type === "PLAIN" && !/[\r\n,:#[\]{}'"]/.test(value)) {
      const plain = parseDocument(value);
      if (!plain.errors.length && isScalar(plain.contents) && plain.contents.value === value) encoded = value;
    }
    edits.push({ start, end, value: encoded });
  };
  const FILE_PREFIX = /^[ \t>]*(?:-[ \t]+)?file:[ \t]+$/;
  const TEMPLATE_PREFIX = /^[ \t>]*(?:-[ \t]+)?template:[ \t]+$/;
  const PATH_PREFIX = /^[ \t>]*(?:-[ \t]+)?path:[ \t]+$/;
  const SEQ_ITEM_PREFIX = /^[ \t>]*-[ \t]+$/;
  for (const block of extractWorkbenchMsaBlockSlices(source)) {
    if (block.kind === "molbio-msa") continue;
    const document = parseDocument(block.body, { uniqueKeys: true });
    const root = document.contents;
    if (document.errors.length || !isMap(root) || root.flow || root.anchor || root.has("<<")) continue;
    const bodyLines = block.body.split("\n");
    visitScalar(block, bodyLines, root.get("file", true), FILE_PREFIX);
    visitScalar(block, bodyLines, root.get("template", true), TEMPLATE_PREFIX);
    const templateRef = root.get("templateReference", true);
    if (isMap(templateRef) && !templateRef.flow && !templateRef.anchor && !templateRef.has("<<")) {
      visitScalar(block, bodyLines, templateRef.get("path", true), PATH_PREFIX);
    }
    const templateOrigin = root.get("templateOrigin", true);
    if (isMap(templateOrigin) && !templateOrigin.flow && !templateOrigin.anchor && !templateOrigin.has("<<")) {
      const sourcePaths = templateOrigin.get("sourcePaths", true);
      if (isSeq(sourcePaths) && !sourcePaths.flow && !sourcePaths.anchor) {
        for (const item of sourcePaths.items) visitScalar(block, bodyLines, item, SEQ_ITEM_PREFIX);
      }
    }
    const reads = root.get("reads", true);
    if (isSeq(reads) && !reads.flow && !reads.anchor) {
      for (const map of reads.items.filter(isMap)) {
        if (map.flow || map.anchor || map.has("<<")) continue;
        visitScalar(block, bodyLines, map.get("file", true), FILE_PREFIX);
      }
    }
  }
  const uniqueEdits = new Map(edits.map(edit => [edit.start, edit]));
  for (const edit of [...uniqueEdits.values()].sort((a, b) => b.start - a.start)) {
    source = source.slice(0, edit.start) + edit.value + source.slice(edit.end);
  }
  return source;
}

function tryRenameDirectReviewSource(source: string, kind: "binary" | "text", oldPath: string, newPath: string): string {
  if (!source.includes("molbio-verification-")) return source;
  const fmMatch = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!fmMatch) return source;
  try {
    const doc = parseDocument(fmMatch[1], { uniqueKeys: true, logLevel: "silent" });
    if (doc.errors.length > 0 || !isMap(doc.contents) || doc.contents.flow || doc.contents.anchor || doc.contents.has("<<")) {
      return source;
    }
    return renameDirectReviewSource(source, kind, oldPath, newPath);
  } catch {
    return source;
  }
}

class DirtyTraceEditor extends Error {}

async function followTraceRenames(app: App, incomingChanges: readonly TraceRename[]): Promise<void> {
  // Combine unfinished or aborted moves carried over from immediately preceding
  // batches (multi-step split-batch chains A -> B -> C -> D and aborted multi-trace
  // commits), collapse contiguous chains per TFile, and fail closed on swaps,
  // cascades, or multi-file path collisions.
  const prev = carryover.get(app);
  carryover.delete(app);
  const incomingByRef = new Map<TFile, TraceRename[]>();
  for (const change of incomingChanges) {
    let list = incomingByRef.get(change.reference);
    if (!list) incomingByRef.set(change.reference, list = []);
    list.push(change);
  }
  const retainedPrevSteps: TraceRename[] = [];
  const batchStarts = new Map<TFile, Set<string>>();
  if (prev) {
    const prevByRef = new Map<TFile, TraceRename[]>();
    for (const step of prev.steps) {
      let list = prevByRef.get(step.reference);
      if (!list) prevByRef.set(step.reference, list = []);
      list.push(step);
    }
    for (const [ref, prevSteps] of prevByRef) {
      const prevFinal = prevSteps[prevSteps.length - 1].newPath;
      const nextForRef = incomingByRef.get(ref);
      const keep = nextForRef
        ? nextForRef[0].oldPath === prevFinal
        : ref.path === prevFinal || pending.has(app);
      if (!keep) continue;
      retainedPrevSteps.push(...prevSteps);
      const prevStarts = prev.batchStarts.get(ref);
      if (prevStarts?.size) batchStarts.set(ref, new Set(prevStarts));
    }
  }
  const allChanges = [...retainedPrevSteps, ...incomingChanges];
  const chains = new Map<TFile, string[]>();
  const ambiguous = new Set<TFile>();
  const oldPathRefs = new Map<string, Set<TFile>>();
  for (const change of incomingChanges) {
    let starts = batchStarts.get(change.reference);
    if (!starts) batchStarts.set(change.reference, starts = new Set());
    starts.add(change.oldPath);
  }
  for (const change of allChanges) {
    let refs = oldPathRefs.get(change.oldPath);
    if (!refs) oldPathRefs.set(change.oldPath, refs = new Set());
    refs.add(change.reference);
    const chain = chains.get(change.reference);
    if (!chain) chains.set(change.reference, [change.oldPath, change.newPath]);
    else if (chain[chain.length - 1] === change.oldPath) chain.push(change.newPath);
    else ambiguous.add(change.reference);
  }
  const candidates: TraceRename[] = [];
  for (const [reference, chain] of chains) {
    if (ambiguous.has(reference)) continue;
    const finalPath = chain[chain.length - 1];
    const starts = batchStarts.get(reference) ?? new Set<string>([chain[0]]);
    for (const oldPath of starts) {
      if (oldPath !== finalPath) candidates.push({ reference, oldPath, newPath: finalPath });
    }
  }
  const carryForwardFiles = new Set<TFile>();
  const noteSuperseded = (): void => {
    for (const [reference, chain] of chains) {
      if (ambiguous.has(reference)) continue;
      const finalPath = chain[chain.length - 1];
      if (reference.path !== finalPath) carryForwardFiles.add(reference);
    }
  };
  for (const note of app.vault.getMarkdownFiles()) {
    const notePath = note.path;
    let used: TraceRename[] = [];
    try {
      const source = await app.vault.read(note);
      const observed = candidates.filter(change =>
        oldPathRefs.get(change.oldPath)?.size === 1
        && [...(oldPathRefs.get(change.newPath) ?? [])].every(ref => ref === change.reference)
        && change.reference.path === change.newPath
        && app.vault.getAbstractFileByPath(change.newPath) === change.reference
        && !app.vault.getAbstractFileByPath(change.oldPath));
      used = observed.filter(change =>
        rewriteSangerTracePaths(source, [change]) !== source
        || tryRenameDirectReviewSource(source, "binary", change.oldPath, change.newPath) !== source);
      if (!used.length) {
        noteSuperseded();
        continue;
      }
      const msa = rewriteSangerTracePaths(source, used);
      const next = used.reduce((text, change) => tryRenameDirectReviewSource(text, "binary", change.oldPath, change.newPath), msa);
      if (source === next) continue;
      const assertWritable = (): void => {
        if (used.some(change => change.reference.path !== change.newPath ||
          app.vault.getAbstractFileByPath(change.newPath) !== change.reference || app.vault.getAbstractFileByPath(change.oldPath))) throw new AtomicVaultTextConflictError(notePath);
        if (note.path !== notePath || app.vault.getAbstractFileByPath(notePath) !== note) throw new AtomicVaultTextConflictError(notePath);
        if ((app.workspace?.getLeavesOfType?.("markdown") ?? []).some(leaf => {
          const view = leaf.view as unknown as { file?: TFile; editor?: { getValue(): string } };
          return view.file?.path === notePath && !!view.editor && view.editor.getValue() !== source;
        })) throw new DirtyTraceEditor();
      };
      assertWritable();
      await atomicProcessVaultText(app, note, current => {
        assertWritable();
        if (current !== source) throw new AtomicVaultTextConflictError(notePath);
        return next;
      }, { beforeCommit: assertWritable });
    } catch (error) {
      noteSuperseded();
      if (error instanceof DirtyTraceEditor) { notify.warn(`${notePath} has unsaved edits. Update its Sanger trace path after saving them, or its trace stops counting as private.`); continue; }
      if (error instanceof AtomicVaultTextConflictError) {
        const pendingBatch = pending.get(app);
        const usedSupersededOrPending = used.some(change =>
          change.reference.path !== change.newPath
          || Boolean(pendingBatch?.changes.some(p => p.reference === change.reference)));
        if (usedSupersededOrPending) {
          for (const change of used) carryForwardFiles.add(change.reference);
        } else {
          notify.warn(`${notePath} changed on disk. Update its Sanger trace path after saving your edits.`);
        }
      } else notify.error(`Updating the Sanger trace in ${notePath}`, error);
    }
  }
  noteSuperseded();
  if (carryForwardFiles.size > 0) {
    const nextSteps = allChanges.filter(change => carryForwardFiles.has(change.reference) && !ambiguous.has(change.reference));
    const nextStarts = new Map<TFile, Set<string>>();
    for (const ref of carryForwardFiles) {
      if (ambiguous.has(ref)) continue;
      const starts = batchStarts.get(ref);
      if (starts?.size) nextStarts.set(ref, new Set(starts));
    }
    if (nextSteps.length > 0) carryover.set(app, { steps: nextSteps, batchStarts: nextStarts });
  }
}

/** Folder-child events share one scan/write, serialized with reference renames. */
export function queueSangerTraceRename(app: App, reference: TFile, oldPath: string, newPath = reference.path): Promise<void> {
  if (oldPath === newPath || !/\.(?:ab1|abi)$/i.test(oldPath)) return Promise.resolve();
  const change = { reference, oldPath, newPath };
  const batch = pending.get(app);
  if (batch) { batch.changes.push(change); return batch.result; }
  const changes = [change];
  const result = queueSangerReferenceRename(app, async () => {
    pending.delete(app);
    await followTraceRenames(app, changes);
    // Non-Markdown events use the shared serializer, without reference/DNA work.
    return { ...change, beforeReference: "", afterReference: "" };
  });
  pending.set(app, { changes, result });
  return result;
}
