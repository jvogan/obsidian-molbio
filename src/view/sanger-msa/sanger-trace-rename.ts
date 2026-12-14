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

/** Patch only the complete block scalars emitted by the Builder, retaining all other bytes. */
export function rewriteSangerTracePaths(source: string, changes: readonly PathRename[]): string {
  const lines = source.split("\n"), offsets: number[] = [];
  let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
  const edits: Array<{ start: number; end: number; value: string }> = [];
  for (const block of extractWorkbenchMsaBlockSlices(source)) {
    if (block.kind === "molbio-msa") continue;
    const document = parseDocument(block.body, { uniqueKeys: true });
    const root = document.contents;
    if (document.errors.length || !isMap(root) || root.flow || root.anchor || root.has("<<")) continue;
    const reads = root.get("reads", true);
    const maps = [root, ...(isSeq(reads) && !reads.flow && !reads.anchor ? reads.items.filter(isMap) : [])];
    const bodyLines = block.body.split("\n");
    for (const map of maps) {
      if (map.flow || map.anchor || map.has("<<")) continue;
      const node = map.get("file", true);
      if (!isScalar(node) || typeof node.value !== "string" || !node.range || node.anchor || node.tag
        || !["PLAIN", "QUOTE_SINGLE", "QUOTE_DOUBLE"].includes(node.type ?? "")) continue;
      let value = node.value;
      for (const change of changes) if (value === change.oldPath) value = change.newPath;
      if (value === node.value) continue;
      const before = block.body.slice(0, node.range[0]).split("\n");
      const row = before.length - 1, column = before[row].length;
      const raw = lines[block.lineStart + 1 + row].replace(/\r$/, "");
      const start = offsets[block.lineStart + 1 + row] + raw.length - bodyLines[row].length + column;
      const end = start + node.range[1] - node.range[0];
      const lineStart = source.lastIndexOf("\n", start - 1) + 1, newline = source.indexOf("\n", end);
      if (/[\r\n]/.test(source.slice(start, end))
        || !/^[ \t>]*(?:-[ \t]+)?file:[ \t]+$/.test(source.slice(lineStart, start))
        || !/^[ \t]*\r?$/.test(source.slice(end, newline < 0 ? source.length : newline))) continue;
      let encoded = JSON.stringify(value);
      if (node.type === "QUOTE_SINGLE" && !/[\r\n]/.test(value)) encoded = `'${value.replace(/'/g, "''")}'`;
      else if (node.type === "PLAIN" && !/[\r\n,:#\[\]{}'"]/.test(value)) {
        const plain = parseDocument(value);
        if (!plain.errors.length && isScalar(plain.contents) && plain.contents.value === value) encoded = value;
      }
      edits.push({ start, end, value: encoded });
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, edit.start) + edit.value + source.slice(edit.end);
  return source;
}

class DirtyTraceEditor extends Error {}

async function followTraceRenames(app: App, changes: readonly TraceRename[]): Promise<void> {
  for (const note of app.vault.getMarkdownFiles()) {
    const notePath = note.path;
    try {
      const source = await app.vault.read(note);
      const observed = changes.filter(change => change.reference.path === change.newPath
        && app.vault.getAbstractFileByPath(change.newPath) === change.reference && !app.vault.getAbstractFileByPath(change.oldPath));
      const msa = rewriteSangerTracePaths(source, changes);
      const next = observed.reduce((text, change) => renameDirectReviewSource(text, "binary", change.oldPath, change.newPath), msa);
      if (source === next) continue;
      const assertWritable = (): void => {
        if (next !== msa && observed.some(change => change.reference.path !== change.newPath ||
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
      if (error instanceof DirtyTraceEditor) { notify.warn(`${notePath} has unsaved edits. Update its Sanger trace path after saving them, or its trace stops counting as private.`); continue; }
      if (error instanceof AtomicVaultTextConflictError) notify.warn(`${notePath} changed on disk. Update its Sanger trace path after saving your edits.`);
      else notify.error(`Updating the Sanger trace in ${notePath}`, error);
    }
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
