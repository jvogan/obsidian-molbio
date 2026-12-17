/** Persist only the active root options.customTranslations through parsed YAML nodes. */

import { App, TFile } from "obsidian";
import { resolveCustomTranslationId, type SangerTemplate } from "../../plasmid/sanger-msa";
import { assertSangerSourceRevisions, assertSangerSourceRevisionStats } from "./sanger-source-revisions";
import type { CustomTranslationLane } from "../../plasmid/sanger-msa";
import {
  assertSangerMsaReviewUnchanged,
  bindSangerMsaReference,
  rewriteSangerMsaYaml,
  locateSangerMsaFence,
  stableSangerMsaBlockIdentity,
  validateSangerMsaBlock,
} from "./persist-block-identity";

/**
 * Format a `CustomTranslationLane` as a list-item under `customTranslations:`
 * with 4-space indent for the list marker and 6 for nested fields. Mirrors
 * the indentation produced by Obsidian's `stringifyYaml` for nested arrays.
 */
function stringifyLane(lane: CustomTranslationLane, keyIndent = "  "): string {
  // The list marker lives two spaces below `customTranslations:` and
  // subsequent fields live four spaces below it.
  const itemIndent = `${keyIndent}  `;
  const fieldIndent = `${keyIndent}    `;
  const lines: string[] = [];
  lines.push(`${itemIndent}- id: ${quoteScalar(lane.id)}`);
  lines.push(`${fieldIndent}sourceKind: ${lane.sourceKind}`);
  if (lane.sourceReadId) lines.push(`${fieldIndent}sourceReadId: ${JSON.stringify(lane.sourceReadId)}`);
  if (lane.sourceIndex !== undefined) {
    lines.push(`${fieldIndent}sourceIndex: ${lane.sourceIndex}`);
  }
  lines.push(`${fieldIndent}startBp: ${lane.startBp}`);
  lines.push(`${fieldIndent}endBp: ${lane.endBp}`);
  if (lane.frame !== undefined) {
    lines.push(`${fieldIndent}frame: ${lane.frame}`);
  }
  if (lane.label !== undefined) {
    lines.push(`${fieldIndent}label: ${quoteScalar(lane.label)}`);
  }
  return lines.join("\n");
}

/** Always quote user-controlled strings so YAML cannot reinterpret their type. */
function quoteScalar(s: string): string {
  return JSON.stringify(s);
}

/**
 * Build the replacement YAML for the `customTranslations:` block. Returns
 * an empty string when `lanes` is empty — caller treats that as "remove
 * the entire customTranslations key".
 */
export function buildCustomTranslationsYaml(lanes: CustomTranslationLane[]): string {
  return buildCustomTranslationsYamlAtIndent(lanes, "  ");
}

function buildCustomTranslationsYamlAtIndent(
  lanes: CustomTranslationLane[],
  keyIndent: string,
): string {
  if (lanes.length === 0) return "";
  const lines: string[] = [`${keyIndent}customTranslations:`];
  for (const lane of lanes) lines.push(stringifyLane(lane, keyIndent));
  return lines.join("\n");
}

interface SectionInfo {
  lineStart: number;
  lineEnd: number;
}

/** Replace only the active root translation list, preserving unrelated review metadata. */
export function rewriteCustomTranslationsInSource(
  source: string,
  sectionInfo: SectionInfo,
  lanes: CustomTranslationLane[],
): string {
  if (!locateSangerMsaFence(source.split("\n"), sectionInfo)) return source;
  return rewriteSangerMsaYaml(source, sectionInfo, (value) => {
    if (lanes.length === 0) {
      if (value.options && typeof value.options === "object") delete value.options.customTranslations;
      return;
    }
    if (value.options == null) value.options = {};
    if (typeof value.options !== "object" || Array.isArray(value.options)) {
      throw new Error("Custom translations need an options mapping; fix options and retry.");
    }
    const previous = Array.isArray(value.options.customTranslations) ? value.options.customTranslations : [];
    value.options.customTranslations = lanes.map((lane) => {
      const merged = { ...previous.find((item: any) => resolveCustomTranslationId(item) === lane.id) };
      // These fields belong to the plugin; everything else belongs to the
      // scientist. Missing optional fields must still be removable on edit.
      for (const key of ["id", "sourceKind", "sourceIndex", "sourceReadId", "startBp", "endBp", "frame", "label"]) delete merged[key];
      return { ...merged, ...lane };
    });
  });
}

/**
 * High-level orchestrator: reads the MD source, rewrites the
 * `customTranslations:` block at `sectionInfo`, writes it back atomically
 * via `app.vault.process`.
 *
 * No-op (no write) when the rewrite produces the same content — avoids
 * spurious modification events on the vault and avoids bumping mtime
 * needlessly.
 */
export async function persistCustomTranslationsToSource(
  app: App,
  sourcePath: string,
  sectionInfo: SectionInfo,
  lanes: CustomTranslationLane[],
  expectedBlockBody: string,
  template?: SangerTemplate,
): Promise<string> {
  const file = app.vault.getAbstractFileByPath(sourcePath);
  if (!(file instanceof TFile)) {
    throw new Error(
      `persistCustomTranslationsToSource: source path "${sourcePath}" doesn't resolve to a TFile`,
    );
  }
  const snapshots = template?.sourceRevision ? [template.sourceRevision] : [];
  await assertSangerSourceRevisions(app, snapshots);
  let locatedTarget = false;
  let savedBody = "";
  await app.vault.process(file, (source) => {
    const lines = source.split("\n");
    const target = locateSangerMsaFence(lines, sectionInfo);
    if (!target) return source;
    const liveBlockBody = lines.slice(target.bodyStart, target.bodyEnd + 1).join("\n") + "\n";
    if (
      stableSangerMsaBlockIdentity(liveBlockBody) !==
      stableSangerMsaBlockIdentity(expectedBlockBody)
    ) {
      return source;
    }
    locatedTarget = true;
    assertSangerSourceRevisionStats(app, snapshots);
    assertSangerMsaReviewUnchanged(liveBlockBody, expectedBlockBody, "translations");
    const bound = bindSangerMsaReference(source, sectionInfo, template);
    const boundSection = { ...sectionInfo, lineEnd: sectionInfo.lineEnd + bound.split("\n").length - lines.length };
    const updated = rewriteCustomTranslationsInSource(bound, boundSection, lanes);
    const updatedLines = updated.split("\n");
    savedBody = updatedLines.slice(target.bodyStart, target.bodyEnd + 1 + updatedLines.length - lines.length).join("\n") + "\n";
    validateSangerMsaBlock(savedBody);
    return updated;
  });
  if (!locatedTarget) {
    throw new Error(
      "The Sanger MSA codeblock moved or changed before custom translations could be saved; reopen the note and retry.",
    );
  }
  return savedBody;
}
