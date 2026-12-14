import type { App, TFile } from "obsidian";
import { assertOpenEditorsCurrent, saveInOpenMarkdownEditor } from "../view/workbench-sequence-edit-guard";
import { atomicProcessVaultText } from "./source-frontmatter";

/** Keep the reviewed file and every open source editor bound to this write until commit. */
export function processEditorSafeText(
  app: App,
  file: TFile,
  expectedPath: string,
  transform: (source: string) => string,
  checkRelatedFile?: () => void,
): Promise<string> {
  let original: string;
  const checkTarget = () => {
    checkRelatedFile?.();
    if (file.path !== expectedPath || app.vault.getAbstractFileByPath(expectedPath) !== file) {
      throw new Error(`The note at "${expectedPath}" was moved or replaced. Reopen it and try again.`);
    }
    assertOpenEditorsCurrent(app, file, original);
  };
  return atomicProcessVaultText(app, file, source => {
    original = source;
    checkTarget();
    return transform(source);
  }, {
    beforeCommit: checkTarget,
    commitInEditor: (source, next, readCommitted) => saveInOpenMarkdownEditor(app, file, source, next, readCommitted),
  });
}
