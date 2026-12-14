/**
 * notebook-graph-repair.ts - Reviewable repair actions for graph/metadata drift.
 *
 * This pure planner converts schema repair issues and graph diagnostics into
 * deterministic actions. A UI or agent can present these as previewed repairs;
 * this module deliberately does not write files.
 */

import { buildMolBioSchemaRepairReport, stableMolBioObjectId, type MolBioSchemaNoteFact, type MolBioSchemaRepairIssue, type MolBioSchemaRepairReport } from "./molbio-schema-registry";
import {
  CANONICAL_KEY_BY_KIND,
  type RelationKind,
} from "./molbio-relation-keys";
import type { MolBioFrontmatterInputValue } from "./notebook-schema";
import { portableSourcePathReason, sanitizePortablePathSegment } from "./portable-path";

export type NotebookGraphRepairActionKind =
  | "apply-frontmatter-patch"
  | "create-stub-note"
  | "canonicalize-relation-key"
  | "register-artifact"
  | "attach-inventory"
  | "mark-citation-edge"
  | "inspect-manually";

export interface MissingGraphLink {
  sourcePath: string;
  target: string;
  relation: RelationKind | "unknown";
  title?: string;
}

export interface GraphRelationDrift {
  path: string;
  legacyKey: string;
  canonicalKind: RelationKind;
  value: MolBioFrontmatterInputValue;
}

export interface NotebookGraphRepairPlanInput {
  notes?: MolBioSchemaNoteFact[];
  schemaReport?: MolBioSchemaRepairReport;
  missingLinks?: MissingGraphLink[];
  relationDrifts?: GraphRelationDrift[];
}

export interface NotebookGraphRepairAction {
  id: string;
  kind: NotebookGraphRepairActionKind;
  path: string;
  title: string;
  summary: string;
  severity: "error" | "warning" | "info";
  suggestedPatch?: Record<string, MolBioFrontmatterInputValue>;
  stubPath?: string;
  stubMarkdown?: string;
  relation?: RelationKind | "unknown";
  target?: string;
}

export interface NotebookGraphRepairPlan {
  actionCount: number;
  actions: NotebookGraphRepairAction[];
  schemaReport: MolBioSchemaRepairReport;
}

export function buildNotebookGraphRepairPlan(input: NotebookGraphRepairPlanInput = {}): NotebookGraphRepairPlan {
  const schemaReport = input.schemaReport ?? buildMolBioSchemaRepairReport(input.notes ?? []);
  const actions: NotebookGraphRepairAction[] = [];
  for (const issue of schemaReport.issues) actions.push(actionFromSchemaIssue(issue));
  for (const drift of input.relationDrifts ?? []) actions.push(actionFromRelationDrift(drift));
  for (const missing of input.missingLinks ?? []) actions.push(actionFromMissingLink(missing));
  const deduped = dedupeActions(actions).sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
  return { actionCount: deduped.length, actions: deduped, schemaReport };
}

function actionFromSchemaIssue(issue: MolBioSchemaRepairIssue): NotebookGraphRepairAction {
  return {
    id: stableId(["schema", issue.path, issue.field, issue.message]),
    kind: issue.suggestedPatch ? "apply-frontmatter-patch" : "inspect-manually",
    path: issue.path,
    title: `Repair ${issue.field}`,
    summary: issue.message,
    severity: issue.severity,
    suggestedPatch: issue.suggestedPatch,
  };
}

function actionFromRelationDrift(drift: GraphRelationDrift): NotebookGraphRepairAction {
  const canonical = CANONICAL_KEY_BY_KIND[drift.canonicalKind];
  return {
    id: stableId(["drift", drift.path, drift.legacyKey, canonical ?? drift.canonicalKind]),
    kind: canonical ? "canonicalize-relation-key" : "inspect-manually",
    path: drift.path,
    title: canonical ? `Canonicalize ${drift.legacyKey}` : `Inspect ${drift.legacyKey}`,
    summary: canonical
      ? `Move relation value from "${drift.legacyKey}" to canonical "${canonical}".`
      : `No canonical key is registered for relation kind "${drift.canonicalKind}".`,
    severity: "info",
    relation: drift.canonicalKind,
    suggestedPatch: canonical ? { [canonical]: drift.value } : undefined,
  };
}

function actionFromMissingLink(link: MissingGraphLink): NotebookGraphRepairAction {
  const sourcePath = safeRepairSourcePath(link.sourcePath);
  const target = cleanTarget(link.target);
  const stubPath = stubPathForTarget(target);
  const relation = link.relation;
  const kind = relation === "artifact"
    ? "register-artifact"
    : relation === "stock" || relation === "material"
      ? "attach-inventory"
      : relation === "reference"
        ? "mark-citation-edge"
        : "create-stub-note";
  return {
    id: stableId(["missing", sourcePath, target, relation]),
    kind,
    path: sourcePath,
    title: `Resolve missing ${relation} link`,
    summary: `The ${relation} link "${link.target}" does not resolve from ${sourcePath}.`,
    severity: relation === "unknown" ? "warning" : "info",
    relation,
    target: link.target,
    stubPath,
    stubMarkdown: stubNote(stubPath, link.title ?? target, relation, sourcePath),
  };
}

function stubNote(path: string, title: string, relation: RelationKind | "unknown", sourcePath: string): string {
  const cleanTitle = cleanMarkdownTitle(title.replace(/\.md$/i, "")) || baseName(path);
  const id = stableMolBioObjectId(schemaKeyForRelation(relation), path);
  const lines = relation === "stock" || relation === "material"
    ? [
      "type: molbio-inventory",
      "molbio-kind: inventory",
      "molbio-schema-version: inventory.v1",
      `molbio_id: ${JSON.stringify(id)}`,
      `id: ${JSON.stringify(id)}`,
      `name: ${JSON.stringify(cleanTitle)}`,
      "kind: unknown",
      "inventory_kind: unknown",
      "status: needs-review",
      "molbio-status: needs-review",
      "repair-stub: true",
      "repair_stub: true",
    ]
    : [
      "type: molbio-research-object",
      // `source` is retained as the relation-facing kind for backwards
      // compatibility with existing graph repair previews. The canonical
      // research schema is supplied by molbio-research-kind below, so schema
      // inference still resolves this stub as article/artifact/material/etc.
      `molbio-kind: ${relation === "reference" ? JSON.stringify("source") : JSON.stringify(researchKindForRelation(relation))}`,
      `molbio-research-kind: ${JSON.stringify(researchKindForRelation(relation))}`,
      "molbio-research-schema: molbio.research.v1",
      `molbio_id: ${JSON.stringify(id)}`,
      `title: ${JSON.stringify(cleanTitle)}`,
      "molbio-status: needs-review",
      "repair-stub: true",
      "repair_stub: true",
    ];
  return [
    "---",
    ...lines,
    `molbio-source-note: ${JSON.stringify(sourcePath)}`,
    "---",
    "",
    `# ${cleanTitle}`,
    "",
    `Draft note created to repair a missing ${relation} graph link from ${renderSourceReference(sourcePath)}. Fill in its details and review it.`,
    "",
  ].join("\n");
}

/**
 * Render the source note without allowing a vault filename to become
 * Markdown/wikilink syntax.  Ordinary paths remain clickable; paths with
 * Obsidian fragment delimiters or control characters are deliberately shown
 * as code so a repair stub cannot manufacture a second link or heading.
 */
function renderSourceReference(sourcePath: string): string {
  const clean = sourcePath
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const linkTarget = clean.replace(/\.md$/i, "");
  const hasUnsafeLinkSyntax = ["\\", "[", "]", "#", "^", "|", "`"].some((token) => linkTarget.includes(token));
  if (linkTarget && linkTarget !== UNKNOWN_REPAIR_SOURCE && !hasUnsafeLinkSyntax) return `[[${linkTarget}]]`;
  return `\`${clean.replace(/`/g, "'") || "unknown source"}\``;
}

const UNKNOWN_REPAIR_SOURCE = "unknown source";

/** Keep source provenance useful for ordinary vault paths without copying a
 * machine root, URI payload, or traversal spelling into a generated stub. */
function safeRepairSourcePath(value: string): string {
  const clean = String(value ?? "")
    .replace(/[\u0000\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean && !portableSourcePathReason(clean) ? clean : UNKNOWN_REPAIR_SOURCE;
}

function schemaKeyForRelation(relation: RelationKind | "unknown"): string {
  return relation === "stock" || relation === "material" ? "inventory" : "research-object";
}

function researchKindForRelation(relation: RelationKind | "unknown"): string {
  if (relation === "artifact") return "artifact";
  if (relation === "reference") return "article";
  if (relation === "material" || relation === "stock") return "material";
  return "result";
}

function kindForRelation(relation: RelationKind | "unknown"): string {
  if (relation === "reference") return "source";
  if (relation === "stock" || relation === "material") return "inventory";
  if (relation === "artifact") return "artifact";
  if (relation === "protein") return "protein";
  if (relation === "primer") return "primer";
  return "other";
}

function dedupeActions(actions: NotebookGraphRepairAction[]): NotebookGraphRepairAction[] {
  const out = new Map<string, NotebookGraphRepairAction>();
  for (const action of actions) out.set(action.id, action);
  return [...out.values()];
}

function cleanTarget(value: string): string {
  return value.trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .trim()
    // Obsidian heading/block fragments are link metadata, not filesystem
    // names. Leaving them here used to create `Sample#Results.md` stubs.
    .replace(/[\#\^].*$/, "")
    .trim();
}

function stubPathForTarget(target: string): string {
  const raw = target.endsWith(".md") ? target : `${target}.md`;
  const segments = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  const safe = segments.map((segment) => sanitizePortablePathSegment(segment, { fallback: "Untitled" }));
  return safe.length > 0 ? safe.join("/") : "Untitled.md";
}

function cleanMarkdownTitle(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/^\s{0,3}#{1,6}\s*/g, "")
    .replace(/[\\`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function baseName(path: string): string {
  return path.split("/").pop()?.replace(/\.md$/i, "") || "Untitled";
}

function stableId(parts: unknown[]): string {
  const text = parts.map((part) => String(part ?? "")).join("\u0000");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `repair-${(hash >>> 0).toString(36)}`;
}

function severityRank(value: "error" | "warning" | "info"): number {
  return value === "error" ? 0 : value === "warning" ? 1 : 2;
}
