import type { App, TFile } from "obsidian";
import { PRIMER_KEYS } from "./molbio-relation-keys";
import { mutateSourceFrontmatter } from "./util/source-frontmatter";
import { notify } from "./util/notify";

/** Obsidian updates wikilinks itself; plain primer paths need the same rename. */
export function registerPrimerLinkRenames(app: App): () => void {
  type Change = { before: unknown; after: unknown };
  type RenameSnapshot = Map<TFile, Map<string, Change>>;
  let pending = Promise.resolve();
  let disposed = false;
  const queuedSnapshots: RenameSnapshot[] = [];
  const ref = app.vault.on("rename", (file, oldPath) => {
    // Capture paths, referring notes and values synchronously. A later note at
    // oldPath is a different primer, even if this rename is still queued.
    const newPath = file.path;
    const descendants = !("extension" in file);
    if (!descendants && (file as { extension?: string }).extension !== "md") return;
    const snapshot: RenameSnapshot = new Map();
    const needsRelinking = new Set<string>();
    // live28, live29 (Obsidian 1.15.1): at the rename event a renamed note's metadata is still kept under its old path, so
    // every rename or move of any note showed "Relink primers in Relations for: <that note>". Read it there.
    const before = (note: { path: string }): string | null => note === (file as unknown) ? oldPath
      : descendants && note.path.startsWith(`${newPath}/`) ? oldPath + note.path.slice(newPath.length) : null;
    for (const note of app.vault.getMarkdownFiles()) {
      const earlier = before(note);
      const cache = app.metadataCache?.getFileCache?.(note) ?? (earlier ? app.metadataCache?.getCache?.(earlier) : null);
      // Without a synchronous value snapshot, guessing from a later read is
      // unsafe. Leave unparsed notes alone and identify them for the reader.
      if (!cache) { needsRelinking.add(note.path); continue; }
      const cached = cache.frontmatter;
      if (!cached) continue;
      const changes = new Map<string, Change>();
      for (const key of PRIMER_KEYS) {
        if (!(key in cached)) continue;
        let before: unknown = JSON.parse(JSON.stringify(cached[key]));
        // Metadata may lag two rapid renames. Project only earlier captured
        // values, so an event chain still follows the same reference.
        for (const queued of queuedSnapshots) {
          const prior = queued.get(note)?.get(key);
          if (prior && JSON.stringify(before) === JSON.stringify(prior.before)) before = prior.after;
        }
        const after = remapPrimerPath(before, oldPath, newPath, descendants);
        if (JSON.stringify(before) !== JSON.stringify(after)) changes.set(key, { before, after });
      }
      if (changes.size) snapshot.set(note, changes);
    }
    queuedSnapshots.push(snapshot);
    pending = pending.then(async () => {
      try {
        if (disposed) return;
        for (const [note, changes] of snapshot) {
          try {
            await app.vault.process(note, (source) => {
              // Check at the write boundary, after all queued reads/writes.
              // A recreated old path makes the intended target ambiguous.
              if (app.vault.getAbstractFileByPath(oldPath)) {
                needsRelinking.add(note.path);
                return source;
              }
              return mutateSourceFrontmatter(source, (fm) => {
                for (const [key, change] of changes) {
                  if (JSON.stringify(fm[key]) === JSON.stringify(change.before)) fm[key] = change.after;
                  else needsRelinking.add(note.path);
                }
              });
            });
          } catch (error) {
            needsRelinking.add(note.path);
            console.warn("MolBio: could not update primer links after rename", error);
          }
        }
        if (needsRelinking.size) notify.warn(`Relink primers in Relations for: ${[...needsRelinking].join(", ")}`);
      } finally {
        queuedSnapshots.splice(queuedSnapshots.indexOf(snapshot), 1);
      }
    });
    return pending;
  });
  return () => { disposed = true; app.vault.offref(ref); };
}

function remapPrimerPath(value: unknown, oldPath: string, newPath: string, descendants: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => remapPrimerPath(item, oldPath, newPath, descendants));
  if (typeof value !== "string" || value.trim().startsWith("[[")) return value;
  const oldStem = oldPath.replace(/\.md$/i, "");
  if (value === oldPath) return newPath;
  if (value === oldStem) return newPath.replace(/\.md$/i, "");
  if (descendants && value.startsWith(`${oldPath}/`)) return `${newPath}${value.slice(oldPath.length)}`;
  return value;
}
