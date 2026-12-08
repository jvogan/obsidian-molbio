import { TFile, type App, type TAbstractFile } from "obsidian";
import { privateArtifactReferences } from "./notebook-export-linked-artifacts";
import { isMap, isScalar, parseDocument, stringify } from "./plasmid/yaml-browser";
import { notify } from "./util/notify";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { assertOpenEditorsCurrent } from "./view/workbench-sequence-edit-guard";

const ARTIFACT_LIST_KEYS = ["artifacts", "molbio-artifacts"] as const;

function canonicalArtifactPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

/** Obsidian updates Markdown links. Keep the corresponding Properties in sync. */
export function registerNotebookArtifactRenames(app: App): () => void {
  const { vault } = app;
  let pending = Promise.resolve();
  let disposed = false;
  const pendingMetadata = new WeakSet<TFile>();
  const markPending = (file: TAbstractFile) => {
    if (file instanceof TFile && file.extension.toLowerCase() === "md") pendingMetadata.add(file);
  };
  const createRef = vault.on("create", markPending);
  const modifyRef = vault.on("modify", markPending);
  const metadataRef = app.metadataCache.on("changed", file => { pendingMetadata.delete(file); });
  const ref = vault.on("rename", (file, oldPath) => {
    if (file.path === oldPath) return;
    const moved = new Map<string, TFile>();
    if (file instanceof TFile) {
      moved.set(oldPath, file);
    } else {
      const prefix = `${file.path}/`;
      for (const descendant of vault.getFiles()) {
        if (descendant.path.startsWith(prefix)) moved.set(`${oldPath}/${descendant.path.slice(prefix.length)}`, descendant);
      }
    }
    if (!moved.size) return;
    const notes = vault.getMarkdownFiles().filter(note => {
      const cache = app.metadataCache.getFileCache(note);
      // Notes being indexed can already contain a newly saved artifact.
      if (!cache || pendingMetadata.has(note)) return true;
      return privateArtifactReferences(cache.frontmatter ?? {}, note.path)
        .some(ref => ref.path && moved.has(canonicalArtifactPath(ref.path)));
    });
    const rename = (path: string): string => {
      const prior = canonicalArtifactPath(path);
      const target = moved.get(prior);
      if (!target || target.path === prior) return path;
      const earlierOccupant = vault.getAbstractFileByPath(prior);
      if ((earlierOccupant && earlierOccupant !== target) || vault.getAbstractFileByPath(target.path) !== target) {
        throw new Error(`The attachment at ${prior} was replaced or removed during its move.`);
      }
      return target.path;
    };
    pending = pending.then(async () => {
      const needsReview: string[] = [];
      for (const note of notes) {
        if (disposed) return;
        const notePath = note.path;
        try {
          const source = await vault.read(note);
          if (disposed || rewriteArtifactPaths(source, rename) === source) continue;
          // Use Obsidian's text transaction so the automatic Markdown link
          // update and this Properties update each see the latest source.
          await vault.process(note, (current) => {
            if (disposed) return current;
            if (note.path !== notePath || vault.getAbstractFileByPath(notePath) !== note) {
              throw new Error(`The entry at ${notePath} moved during the update.`);
            }
            assertOpenEditorsCurrent(app, note, current);
            return rewriteArtifactPaths(current, rename);
          });
        } catch (error) {
          needsReview.push(note.path);
          console.warn("MolBio: could not update an attachment reference after its move", error);
        }
      }
      if (!disposed && needsReview.length) notify.warn(`Review notebook attachment paths in: ${needsReview.join(", ")}`);
    }).catch(error => console.warn("MolBio: could not reconcile notebook attachment paths", error));
    return pending;
  });
  return () => {
    disposed = true;
    vault.offref(createRef);
    vault.offref(modifyRef);
    vault.offref(ref);
    app.metadataCache.offref(metadataRef);
  };
}

function rewriteArtifactPaths(source: string, rename: (path: string) => string): string {
  const fence = /^(\uFEFF?---[ \t]*\r?\n)(?:(---[ \t]*(?:\r?\n|$))|([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$))/.exec(source);
  if (!fence?.[3]) return source;
  const yaml = fence[3];
  const document = parseDocument(yaml, { version: "1.2", uniqueKeys: true, stringKeys: true, logLevel: "silent" });
  if (document.errors.length || !isMap(document.contents)) return source;
  const frontmatter = document.toJS({ maxAliasCount: 50 }) as Record<string, unknown>;
  const expected = { ...frontmatter };
  const patches: { start: number; end: number; text: string }[] = [];
  for (const key of ARTIFACT_LIST_KEYS) {
    if (!Object.hasOwn(frontmatter, key)) continue;
    const current = frontmatter[key];
    expected[key] = Array.isArray(current)
      ? current.map((entry, index) => remapEntry(entry, [key, index]))
      : remapEntry(current, [key]);
  }
  if (!patches.length) return source;

  let updated = source;
  const offset = fence[1].length;
  for (const { start, end, text } of patches.sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, offset + start) + text + updated.slice(offset + end);
  }
  // Editing an anchor can change aliases anywhere in Properties. Check the
  // complete parsed mapping so indirect edits never reach the saved note.
  if (JSON.stringify(parseSourceFrontmatter(updated).frontmatter) !== JSON.stringify(expected)) {
    throw new Error("An alias or shared YAML value would change additional Properties.");
  }
  return updated;

  function patchScalar(path: (string | number)[], value: string, replacement: string): string {
    if (value === replacement) return value;
    const node = document.getIn(path, true);
    if (!isScalar(node) || node.value !== value || !node.range) {
      throw new Error("An aliased attachment property requires a manual update.");
    }
    const [start, end] = node.range;
    const original = yaml.slice(start, end);
    if (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") {
      // Retain the block indicator, header comments, indentation and chomping
      // for the single-line values that can represent an exact attachment path.
      const block = /^[^\r\n]*\r?\n([ \t]*)([^\r\n]+?)([ \t]*(?:\r?\n)*)$/.exec(original);
      if (!block || block[2] !== value.trim() || /[\r\n]/.test(replacement)) {
        throw new Error("A multiline attachment property requires a manual update.");
      }
      const valueStart = start + original.indexOf("\n") + 1 + block[1].length;
      patches.push({ start: valueStart, end: valueStart + block[2].length, text: replacement });
      return value.replace(block[2], () => replacement);
    }
    if (/[\r\n]/.test(original)) throw new Error("A multiline attachment property requires a manual update.");
    let text: string;
    if (node.type === "QUOTE_SINGLE" && !/[\u0000-\u001f]/.test(replacement)) {
      text = `'${replacement.replace(/'/g, "''")}'`;
    } else if (node.type === "QUOTE_DOUBLE" || /[\u0000-\u001f,[\]{}]/.test(replacement)) {
      text = JSON.stringify(replacement);
    } else {
      text = stringify(replacement, { lineWidth: 0 }).trimEnd();
    }
    patches.push({ start, end, text });
    return replacement;
  }

  function remapEntry(entry: unknown, path: (string | number)[]): unknown {
    if (typeof entry === "string") return patchScalar(path, entry, rename(entry));
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    const pathKey = typeof record.path === "string" && record.path.trim() ? "path" : "href";
    const oldPath = record[pathKey];
    if (typeof oldPath !== "string") return entry;
    const newPath = rename(oldPath);
    if (oldPath === newPath) return entry;
    const oldName = oldPath.trim().split(/[\\/]/).at(-1);
    const newName = newPath.slice(newPath.lastIndexOf("/") + 1);
    const updated = { ...record, [pathKey]: patchScalar([...path, pathKey], oldPath, newPath) };
    if (pathKey === "path" && typeof record.href === "string"
      && canonicalArtifactPath(record.href) === canonicalArtifactPath(oldPath)) {
      updated.href = patchScalar([...path, "href"], record.href, newPath);
    }
    for (const key of ["name", "filename"]) {
      const field = record[key];
      if (typeof field === "string" && field.trim() === oldName) {
        updated[key] = patchScalar([...path, key], field, newName);
      }
    }
    return updated;
  }
}
