/**
 * notebook-bases-metadata.ts - Shared projection fields for Obsidian Bases.
 *
 * These fields are intentionally simple strings/numbers/lists so generated
 * notes can be queried by native `.base` views without running a sync command.
 */

import type { MolBioFrontmatterInputValue } from "./notebook-schema";

// A saved direct Sanger verdict is trustworthy only under its current evidence policy.
// @ts-expect-error TS5097 -- direct Node test imports require the TypeScript extension.
import { SANGER_VERIFICATION_EVIDENCE_VERSION } from "./plasmid/sanger-msa.ts";

export function directVerificationNeedsReview(fm: Record<string, unknown> | null | undefined): boolean {
  const status = fm?.["molbio-verification-status"];
  return typeof status === "string" && status.trim().toLowerCase() === "verified"
    && fm?.["molbio-verification-evidence-version"] !== SANGER_VERIFICATION_EVIDENCE_VERSION;
}

function normalizedVerificationStatus(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const canonical = value.trim().toLowerCase();
  return canonical === "verified" || canonical === "warning" || canonical === "unverified" ? canonical : value;
}

/** Canonical direct Sanger verdict only; descriptive legacy aliases are not evidence. */
export function effectiveCanonicalDirectVerification(
  fm: Record<string, unknown> | null | undefined,
  fallback = "unverified",
): string {
  if (directVerificationNeedsReview(fm)) return "warning";
  return normalizedVerificationStatus(fm?.["molbio-verification-status"], fallback);
}

/** Keep legacy alias semantics; only canonical direct Sanger verdicts carry this version contract. */
export function effectiveDirectVerification(fm: Record<string, unknown> | null | undefined, fallback = "unverified"): string {
  if (fm?.["molbio-verification-status"] != null) return effectiveCanonicalDirectVerification(fm, fallback);
  return normalizedVerificationStatus(fm?.["verification-status"], fallback);
}


export type MolBioNodeRole =
  | "construct"
  | "part"
  | "primer"
  | "assembly-level"
  | "report"
  | "source"
  | "artifact"
  | "material"
  | "evidence"
  | "experiment"
  | "project"
  | "import-export"
  | "note";

export interface MolBioBasesProjectionInput {
  kind?: string;
  researchKind?: string;
  status?: string;
  curationStatus?: string;
  verificationStatus?: string;
  hasSequence?: boolean;
  nodeRole?: string;
  nodeState?: string;
  reviewBadges?: readonly string[];
  evidenceCount?: number;
  lineageDepth?: number;
}

export interface MolBioLineageNode {
  path: string;
  parentPaths: readonly string[];
}

export function buildMolBioBasesProjection(
  input: MolBioBasesProjectionInput,
): Record<string, MolBioFrontmatterInputValue> {
  const role = input.nodeRole ?? molBioNodeRoleFor(input.kind, input.researchKind);
  const state = input.nodeState ?? molBioNodeStateFor(input);
  return dropUndefined({
    "molbio-node-role": role,
    "molbio-node-state": state,
    "molbio-review-badges": input.reviewBadges && input.reviewBadges.length > 0
      ? [...input.reviewBadges]
      : [],
    "molbio-curation-state": normalize(input.curationStatus) || undefined,
    "molbio-evidence-count": input.evidenceCount,
    "molbio-lineage-depth": input.lineageDepth,
  });
}

/** Resolve a plasmid's stored or default review badges without losing an explicit empty list. */
export function effectivePlasmidReviewBadges(
  frontmatter: Record<string, unknown> | null | undefined,
  input: { hasSequence?: boolean; verificationStatus?: string; featureCount?: number },
): string[] {
  if (frontmatter && Object.prototype.hasOwnProperty.call(frontmatter, "molbio-review-badges")) {
    const raw = frontmatter["molbio-review-badges"];
    const badges = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string")
      : typeof raw === "string" && raw.trim() ? [raw.trim()] : [];
    if ((directVerificationNeedsReview(frontmatter) || effectiveDirectVerification(frontmatter) === "verified") && !badges.includes("verification-needed")) badges.push("verification-needed");
    return badges;
  }
  return [
    input.hasSequence === false ? "missing-sequence" : null,
    !directVerificationNeedsReview(frontmatter) && effectiveDirectVerification(frontmatter) !== "verified" && input.verificationStatus === "verified" ? null : "verification-needed",
    input.featureCount === 0 ? "no-features" : null,
  ].filter((badge): badge is string => badge != null);
}

/**
 * Count portable evidence references. Activity and bookmarks are intentionally
 * excluded: they describe history/navigation, not evidence.
 */
const LEGACY_EVIDENCE_FIELDS = ["artifacts", "links", "evidence", "references", "reference"];

export function evidenceCountFromFrontmatter(
  frontmatter: Record<string, unknown> | null | undefined,
  fields = [...LEGACY_EVIDENCE_FIELDS, "molbio-artifacts"],
): number {
  if (!frontmatter) return 0;
  let count = 0;
  for (const key of fields) {
    const value = frontmatter[key];
    if (Array.isArray(value)) count += value.filter((item) => item != null && item !== "").length;
    else if (typeof value === "string" && value.trim()) count++;
  }
  return count;
}

/** Keep the registered schema projection's original reference-count contract. */
export function legacyMolBioEvidenceCount(frontmatter: Record<string, unknown>): number {
  if (Object.prototype.hasOwnProperty.call(frontmatter, "molbio-evidence-count")) {
    const explicit = frontmatter["molbio-evidence-count"];
    if (typeof explicit === "number" && Number.isFinite(explicit)) return explicit;
  }
  return evidenceCountFromFrontmatter(frontmatter, LEGACY_EVIDENCE_FIELDS);
}

/** Metadata-only reference count. A stored zero is meaningful; this API has no vault state. */
export function effectiveMolBioEvidenceCount(
  frontmatter: Record<string, unknown> | null | undefined,
): number {
  for (const key of ["evidence-count", "molbio-evidence-count"]) {
    const explicit = frontmatter?.[key];
    if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 0) return explicit;
  }
  return evidenceCountFromFrontmatter(frontmatter);
}

/**
 * Calculate longest parent depth for a vault graph. Roots are depth 0;
 * unresolved parent links count as one edge. Nodes in parent cycles return
 * null, and descendants ignore cyclic branches rather than looping forever.
 */
export function computeMolBioLineageDepths(
  nodes: readonly MolBioLineageNode[],
): Map<string, number | null> {
  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const indexByPath = new Map<string, number>();
  const lowByPath = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cyclic = new Set<string>();
  let nextIndex = 0;

  const findCycles = (path: string): void => {
    const index = nextIndex++;
    indexByPath.set(path, index);
    lowByPath.set(path, index);
    stack.push(path);
    onStack.add(path);

    for (const parent of byPath.get(path)?.parentPaths ?? []) {
      if (!byPath.has(parent)) continue;
      if (!indexByPath.has(parent)) {
        findCycles(parent);
        lowByPath.set(path, Math.min(lowByPath.get(path)!, lowByPath.get(parent)!));
      } else if (onStack.has(parent)) {
        lowByPath.set(path, Math.min(lowByPath.get(path)!, indexByPath.get(parent)!));
      }
    }

    if (lowByPath.get(path) !== indexByPath.get(path)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
    } while (member !== path);

    const selfCycle = component.length === 1
      && (byPath.get(path)?.parentPaths ?? []).includes(path);
    if (component.length > 1 || selfCycle) {
      for (const entry of component) cyclic.add(entry);
    }
  };

  for (const path of byPath.keys()) if (!indexByPath.has(path)) findCycles(path);

  const depths = new Map<string, number | null>();
  const depthFor = (path: string): number | null => {
    if (cyclic.has(path)) return null;
    if (depths.has(path)) return depths.get(path)!;
    const node = byPath.get(path);
    if (!node) return 0;
    if (node.parentPaths.length === 0) {
      depths.set(path, 0);
      return 0;
    }
    let maxParentDepth = -1;
    for (const parent of node.parentPaths) {
      if (!byPath.has(parent)) {
        maxParentDepth = Math.max(maxParentDepth, 0);
        continue;
      }
      const parentDepth = depthFor(parent);
      if (parentDepth != null) maxParentDepth = Math.max(maxParentDepth, parentDepth);
    }
    const depth = maxParentDepth < 0 ? null : maxParentDepth + 1;
    depths.set(path, depth);
    return depth;
  };

  for (const path of byPath.keys()) depths.set(path, depthFor(path));
  return depths;
}

export function molBioNodeRoleFor(kind?: string, researchKind?: string): MolBioNodeRole {
  const normalizedKind = normalize(kind);
  const normalizedResearchKind = normalize(researchKind);
  if (normalizedKind === "plasmid") return "construct";
  if (normalizedKind === "part") return "part";
  if (normalizedKind === "primer") return "primer";
  if (normalizedKind === "assembly-level") return "assembly-level";
  if (normalizedKind === "operation-report") return "report";
  if (normalizedKind === "protein") return "evidence";
  if (normalizedKind === "trace") return "evidence";
  if (normalizedKind === "import-export" || normalizedKind === "export-continuity") return "import-export";
  switch (normalizedResearchKind || normalizedKind) {
    case "article":
    case "protocol":
      return "source";
    case "material":
    case "sample":
      return "material";
    case "experiment":
      return "experiment";
    case "project":
      return "project";
    case "dataset":
    case "result":
      return "evidence";
    case "artifact":
      return "artifact";
    case "eln-sync":
      return "import-export";
    default:
      return "note";
  }
}

/** Read an explicit node role first, then derive the schema default. */
export function effectiveMolBioNodeRole(
  frontmatter: Record<string, unknown> | null | undefined,
  fallbackKind?: string,
): string {
  const graphRole = frontmatter?.["molbio-graph-role"];
  if (typeof graphRole === "string") return graphRole.trim();
  const roleAlias = frontmatter?.["molbio-role"];
  if (typeof roleAlias === "string") return roleAlias.trim();
  const explicit = frontmatter?.["molbio-node-role"];
  if (typeof explicit === "string") return explicit.trim();
  const kind = readString(frontmatter?.["molbio-kind"])
    ?? readString(frontmatter?.type)
    ?? fallbackKind;
  const researchKind = readString(frontmatter?.["molbio-research-kind"]);
  return molBioNodeRoleFor(kind, researchKind);
}

/** Read an explicit node state first, then derive the default from kept fields. */
export function effectiveMolBioNodeState(
  frontmatter: Record<string, unknown> | null | undefined,
  fallback: { hasSequence?: boolean; verificationStatus?: string } = {},
): string {
  const explicit = frontmatter?.["molbio-node-state"];
  const unchecked = effectiveDirectVerification(frontmatter) === "verified";
  if (typeof explicit === "string" && !((directVerificationNeedsReview(frontmatter) || unchecked) && explicit.trim().toLowerCase() === "verified")) return explicit.trim();
  const status = readString(frontmatter?.["molbio-status"])
    ?? readString(frontmatter?.status)
    ?? readString(frontmatter?.state);
  const curationStatus = readString(frontmatter?.["curation-status"])
    ?? readString(frontmatter?.["molbio-curation-status"])
    ?? readString(frontmatter?.["molbio-review-status"]);
  const verificationStatus = effectiveDirectVerification(frontmatter, fallback.verificationStatus ?? "unverified");
  const hasSequence = typeof frontmatter?.["molbio-has-sequence"] === "boolean"
    ? frontmatter["molbio-has-sequence"]
    : fallback.hasSequence;
  const state = molBioNodeStateFor({
    status: status ?? readString(frontmatter?.operation_status) ?? readString(frontmatter?.["molbio-operation-status"]),
    curationStatus,
    verificationStatus,
    hasSequence,
  });
  if (unchecked && state === "verified") return "evidence-unchecked";
  return directVerificationNeedsReview(frontmatter) && (state === "verified" || state === "ready") ? "review" : state;
}

export function molBioNodeStateFor(input: MolBioBasesProjectionInput): string {
  const status = normalize(input.status);
  const curationStatus = normalize(input.curationStatus);
  if (status === "failed" || status === "error") return "failed";
  if (status === "warning" || status === "needs-review" || status === "review") return "review";
  if (input.hasSequence === false) return "missing-sequence";
  if (curationStatus === "draft" || curationStatus === "unreviewed" || curationStatus === "needs-review") return "review";
  if (normalize(input.verificationStatus) === "verified") return "verified";
  if (status === "archived") return "archived";
  return status || "ready";
}

function normalize(value: string | undefined): string {
  return value?.trim().toLowerCase().replace(/\s+/g, "-") ?? "";
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function dropUndefined(
  input: Record<string, MolBioFrontmatterInputValue | undefined>,
): Record<string, MolBioFrontmatterInputValue> {
  return Object.fromEntries(
    Object.entries(input).filter((entry): entry is [string, MolBioFrontmatterInputValue] => entry[1] !== undefined),
  );
}
