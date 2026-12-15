import type { App, TFile } from "obsidian";
import { classifyNotebookKind, noteDisplayName } from "../notebook-classify";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { writeWithPrivateOwnership } from "../standalone-export-privacy";
import { notify } from "../util/notify";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { FuzzySourceModal, type FuzzySourceChoice } from "./fuzzy-source-picker";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { addToExistingEntry, entryScope, isProjectEntryFrontmatter } from "./notebook-entry-links";
import { sequenceFileIsPrivate, withSequenceFilePrivacy } from "./sequence-file-note";
import { assertOpenEditorsCurrent } from "./workbench-sequence-edit-guard";

function stillAtPath(app: App, file: TFile, path: string): boolean {
  return file.path === path && app.vault.getAbstractFileByPath(path) === file;
}

/** Link an existing note from a notebook entry. Only the chosen entry changes. */
export async function chooseSchemeEntry(app: App, file: TFile): Promise<void> {
  const sourcePath = file.path;
  if (file.extension !== "md" || !entryScope(app)(sourcePath) || !stillAtPath(app, file, sourcePath)) {
    notify.warn("Choose a saved note in your notebook to link.");
    return;
  }

  const { mtime, size } = file.stat;
  const source = await app.vault.read(file);
  const { frontmatter, present } = parseSourceFrontmatter(source);
  if ((present && !frontmatter) || frontmatter?.["molbio-template-label"] || isRepairStubFrontmatter(frontmatter)) {
    notify.warn("Choose a saved note in your notebook to link.");
    return;
  }
  const privateOnly = await sequenceFileIsPrivate(app, file, source);
  const inScope = entryScope(app);
  if (!stillAtPath(app, file, sourcePath) || !inScope(sourcePath) || file.stat.mtime !== mtime || file.stat.size !== size) {
    notify.warn("The source note changed. Choose the entry again.");
    return;
  }
  const entries = new Map<string, TFile>();
  const choices: FuzzySourceChoice[] = [];
  for (const entry of app.vault.getMarkdownFiles()) {
    const path = entry.path;
    if (path === sourcePath || !inScope(path)) continue;
    const frontmatter = app.metadataCache.getFileCache(entry)?.frontmatter;
    if (!isProjectEntryFrontmatter(frontmatter)) continue;
    const isPrivate = isResearchFrontmatterPrivate(frontmatter);
    if (privateOnly && !isPrivate) continue;
    const { title } = noteDisplayName({ path, frontmatter });
    entries.set(path, entry);
    choices.push({ value: path, label: isPrivate ? `${title} (private)` : title, note: path });
  }
  if (!choices.length) {
    notify.warn(privateOnly ? "Create a private notebook entry to link this private note." : "Create a notebook entry before linking this note.");
    return;
  }
  choices.sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  new FuzzySourceModal(app, choices, ({ value }) => {
    const entry = entries.get(value);
    if (entry) void linkEntry(app, file, sourcePath, entry, value, privateOnly).catch(error => notify.error("Link to entry", error));
  }, privateOnly ? "Search private notebook entries…" : "Search notebook entries by name or path…").open();
}

async function linkEntry(
  app: App, file: TFile, sourcePath: string, entry: TFile, entryPath: string, privateAtOpen: boolean,
): Promise<void> {
  if (!stillAtPath(app, file, sourcePath) || !stillAtPath(app, entry, entryPath)) {
    throw new Error("A note moved or was replaced. Choose the entry again.");
  }
  const { mtime, size } = file.stat;
  const source = await app.vault.read(file);
  const { frontmatter, present } = parseSourceFrontmatter(source);
  if ((present && !frontmatter) || frontmatter?.["molbio-template-label"] || isRepairStubFrontmatter(frontmatter)) {
    throw new Error("Check the source note’s properties before linking it.");
  }
  const checkSource = () => {
    const inScope = entryScope(app);
    if (!stillAtPath(app, file, sourcePath) || file.stat.mtime !== mtime || file.stat.size !== size
      || !inScope(sourcePath) || !inScope(entryPath)) {
      throw new Error("The notes changed. Choose the entry again.");
    }
    assertOpenEditorsCurrent(app, file, source);
  };

  let added = false;
  await withSequenceFilePrivacy(app, file, source, async (privateNow, assertPublic) => {
    // The first read may have returned old bytes before the change listener was attached.
    if (await app.vault.read(file) !== source) throw new Error("The source note changed. Choose the entry again.");
    checkSource();
    let publicEntry = false;
    const checkRelatedFile = () => {
      checkSource();
      if (publicEntry) assertPublic();
    };
    const transform = (text: string) => {
      // The picker uses the index, which can lag a change to an entry's type or privacy.
      const destination = parseSourceFrontmatter(text).frontmatter;
      if (!isProjectEntryFrontmatter(destination)) throw new Error("This note is no longer a notebook entry.");
      publicEntry = !isResearchFrontmatterPrivate(destination);
      if ((privateAtOpen || privateNow) && publicEntry) {
        throw new Error("Choose a private notebook entry for this private note.");
      }
      if (publicEntry) assertPublic();
      const link = app.fileManager.generateMarkdownLink(file, entryPath);
      const links = classifyNotebookKind({ frontmatter }) === "plasmid" ? { plasmid: [link] } : { attachment: [link] };
      const result = addToExistingEntry(text, links, [], entryPath, app);
      added = result.added > 0;
      return result.markdown;
    };
    // The existing entry carries its own privacy. Only its current text can own the new link.
    await writeWithPrivateOwnership(app, {}, { path: entryPath, content: "" }, {
      overwrite: { file: entry, transform, checkRelatedFile },
    });
  });

  const fragment = document.createDocumentFragment();
  fragment.append(added ? `Linked in ${entryPath}. ` : `Already linked in ${entryPath}. `);
  const open = fragment.appendChild(document.createElement("button"));
  open.type = "button";
  open.textContent = "Open entry";
  const notice = notify.actionable(fragment);
  open.addEventListener("click", () => {
    notice.hide();
    if (!stillAtPath(app, entry, entryPath)) {
      notify.warn("The linked entry moved or was replaced.");
      return;
    }
    void openReceiptFile(app, entry).catch(error => notify.error("Open entry", error));
  });
}
