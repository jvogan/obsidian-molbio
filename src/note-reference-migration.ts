import type { App, TFile } from "obsidian";
import { NOTE_FIELDS, formatNoteReference, noteReferencePath } from "./note-references";
import { buildVaultPathResolver } from "./vault-path-resolver";
import { computeVaultRevision, type VaultRevision } from "./vault-revision";
import { atomicProcessVaultText, parseSourceFrontmatter } from "./util/source-frontmatter";
import { isScalar, parseDocument } from "./plasmid/yaml-browser";
import { planNoteTextWithActivity, readActivityAsync, type ActivityEntry } from "./view/activity-log";

export const NOTE_REFERENCE_MIGRATION_COMMAND = "Maintenance: Update note references to links";
export interface NoteReferenceChange {
  readonly field: string;
  readonly oldValue: string;
  readonly newValue: string;
  readonly target: string;
  readonly replacement: string;
  readonly start: number;
  readonly end: number;
}
export interface NoteReferenceMigrationNote {
  readonly path: string;
  readonly revision: VaultRevision;
  readonly source: string;
  readonly result: string;
  readonly changes: readonly NoteReferenceChange[];
}
export interface NoteReferenceMigrationIssue {
  readonly path: string;
  readonly field: string;
  readonly value: string;
  readonly reason: "stale" | "ambiguous" | "unsupported YAML" | "invalid frontmatter";
}
export interface NoteReferenceMigrationPreview {
  readonly notes: readonly NoteReferenceMigrationNote[];
  readonly issues: readonly NoteReferenceMigrationIssue[];
}

/** Plan from source bytes only. Body links, IDs and artifact objects never supply targets. */
export function planNoteReferenceMigration(
  notes: readonly { path: string; source: string; activity?: readonly ActivityEntry[] }[], allPaths: readonly string[],
): NoteReferenceMigrationPreview {
  const resolver = buildVaultPathResolver(allPaths);
  const exactPaths = new Set(allPaths);
  const planned: NoteReferenceMigrationNote[] = [];
  const issues: NoteReferenceMigrationIssue[] = [];
  const run = new Date().toISOString();
  for (const { path, source, activity } of notes) {
    const parsed = parseSourceFrontmatter(source);
    if (!parsed.present) continue;
    if (!parsed.frontmatter) {
      issues.push({ path, field: "frontmatter", value: "", reason: "invalid frontmatter" });
      continue;
    }
    const fence = /^(?:\uFEFF)?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|$)/.exec(source);
    if (!fence) continue;
    const offset = fence[0].indexOf("\n") + 1;
    const doc = parseDocument(fence[1], { version: "1.2", uniqueKeys: true });
    const changes: NoteReferenceChange[] = [];
    const visit = (value: unknown, location: (string | number)[]): void => {
      if (Array.isArray(value)) { value.forEach((item, index) => visit(item, [...location, index])); return; }
      if (typeof value !== "string" || !value.trim() || value.trim().startsWith("[[")
        || /^[a-z][a-z\d+.-]*:/i.test(value.trim()) || value.trim().startsWith("#")
        || (location[0] === "molbio-verification-report" && value === "self")) return;
      const field = location.map((part, index) => typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${part}`).join("");
      const node = doc.getIn(location, true);
      const anchored = location.some((_, index) => {
        const ancestor = doc.getIn(location.slice(0, index), true);
        return ancestor && typeof ancestor === "object" && "anchor" in ancestor && ancestor.anchor;
      });
      if (!isScalar(node) || !node.range || node.value !== value || node.anchor || anchored) {
        issues.push(Object.freeze({ path, field, value, reason: "unsupported YAML" }));
        return;
      }
      const relative = /^\.\.?\//.test(value.trim());
      const reference = relative ? noteReferencePath(value,
        candidate => exactPaths.has(candidate) ? { path: candidate } : null, path) : value;
      // A normalized relative path must never become a basename lookup.
      const target = relative ? (exactPaths.has(reference) ? reference : "unresolved") : resolver.resolve(reference);
      if (target === "unresolved" || target === "ambiguous") {
        // Bare IDs and descriptions in mixed fields are not missing notes.
        // Keep diagnostics for path-shaped targets and ambiguous real files.
        if (target === "unresolved" && !/[\\/]|\.[a-z\d]+(?=$|[|#])/i.test(value.trim())) return;
        issues.push(Object.freeze({ path, field, value, reason: target === "unresolved" ? "stale" : "ambiguous" }));
        return;
      }
      const newValue = formatNoteReference(target + (value.trim().match(/[|#].*$/)?.[0] ?? ""));
      const start = offset + node.range[0];
      const end = offset + node.range[1];
      const block = node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED";
      const original = source.slice(start, end);
      const comment = block ? original.split(/\r?\n/, 1)[0].match(/#[^\r\n]*/)?.[0] : undefined;
      const newline = block ? original.match(/\r?\n$/)?.[0] ?? "" : "";
      const replacement = JSON.stringify(newValue) + (comment ? ` ${comment}` : "") + newline;
      changes.push(Object.freeze({ field, oldValue: value, newValue, target, replacement, start, end }));
    };
    for (const [key, value] of Object.entries(parsed.frontmatter)) {
      if (NOTE_FIELDS.has(key)) visit(value, [key]);
      else if (key === "links" && Array.isArray(value)) value.forEach((link, index) => {
        if (link && typeof link === "object" && typeof link.target === "string") visit(link.target, [key, index, "target"]);
      });
    }
    if (changes.length) {
      const revision = computeVaultRevision(source);
      let next = source;
      for (const change of [...changes].sort((a, b) => b.start - a.start)) {
        next = next.slice(0, change.start) + change.replacement + next.slice(change.end);
      }
      const result = planNoteTextWithActivity(next, path, {
        action: "edit", by: "user", detail: `Update note references to links: ${changes.length} references updated`,
        metadata: { resultStatus: "succeeded", hashes: { source: revision }, operationId: "update-note-references-to-links", resultDetail: `${run}: ${changes.map(change => change.field).join(", ")}` },
      }, activity);
      planned.push(Object.freeze({ path, revision, source, result, changes: Object.freeze(changes) }));
    }
  }
  return Object.freeze({ notes: Object.freeze(planned), issues: Object.freeze(issues) });
}

export async function previewNoteReferenceMigration(app: App): Promise<NoteReferenceMigrationPreview> {
  const notes = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const source = await app.vault.read(file);
    notes.push({ path: file.path, source, activity: await readActivityAsync(app, file, { sourceText: source }) });
  }
  return planNoteReferenceMigration(notes, app.vault.getFiles().map(file => file.path));
}

/** Refuse an already stale batch before any write; check again in each atomic transaction. */
export async function applyNoteReferenceMigration(app: App, reviewed: readonly NoteReferenceMigrationNote[]): Promise<number> {
  const assertTargets = (note: NoteReferenceMigrationNote): void => {
    for (const change of note.changes) if (!app.vault.getAbstractFileByPath(change.target)) {
      throw new Error(`Target moved: ${change.target}; refresh and review again.`);
    }
  };
  const readCurrent = async (note: NoteReferenceMigrationNote): Promise<TFile> => {
    const file = app.vault.getAbstractFileByPath(note.path) as TFile | null;
    if (!file || file.path !== note.path || computeVaultRevision(await app.vault.read(file)) !== note.revision) {
      throw new Error(`Source note changed: ${note.path}; refresh and review again.`);
    }
    assertTargets(note);
    return file;
  };
  for (const note of reviewed) await readCurrent(note);
  let count = 0;
  for (const note of reviewed) {
    const file = await readCurrent(note);
    await atomicProcessVaultText(app, file, source => {
      if (file.path !== note.path || computeVaultRevision(source) !== note.revision) {
        throw new Error(`Source note changed: ${note.path}; refresh and review again.`);
      }
      assertTargets(note);
      return note.result;
    });
    count += note.changes.length;
  }
  return count;
}
