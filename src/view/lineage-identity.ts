/**
 * Exact-path identity for the legacy Cloning Lineage surface.
 *
 * The old modal keyed nodes by a note basename. That made two notes such as
 * `A/pUC19.md` and `B/pUC19.md` overwrite one another, and a bare `[[pUC19]]`
 * link silently selected whichever note happened to be indexed last. This
 * helper keeps vault paths as node keys and treats bare aliases as resolvable
 * only while they remain unique.
 */

import type { VaultPathIdentityLookup } from "../vault-path-resolver";

export interface LegacyLineageSource {
  /** Vault-relative note path, used as the node's stable identity. */
  path: string;
  /** Parsed plasmid name; the legacy UI still displays the path basename. */
  name: string;
  /** Raw metadata/body parent references. */
  parents: readonly string[];
  /** Optional read failure retained as an explicit incomplete diagnostic. */
  incompleteReason?: string;
}

export type LegacyUnresolvedReason = "missing" | "ambiguous";

export interface LegacyLineageNode {
  /** Actual note paths, or an explicit unresolved sentinel key. */
  key: string;
  name: string;
  /** Empty for missing and ambiguous references. */
  path: string;
  /** Parent and child node keys, never display names. */
  parents: string[];
  children: string[];
  missing: boolean;
  unresolvedReason?: LegacyUnresolvedReason;
}

export interface LegacyLineageGraph {
  nodes: LegacyLineageNode[];
  warnings: string[];
}

interface LegacyReferenceIndex {
  byPath: Map<string, string>;
  byPathWithoutExtension: Map<string, string>;
  byAlias: Map<string, string[]>;
  identityLookup?: VaultPathIdentityLookup;
}

/** Build the legacy lineage graph with path identity and fail-closed aliases. */
export function buildLegacyLineageGraph(
  sources: readonly LegacyLineageSource[],
  identityLookup?: VaultPathIdentityLookup,
): LegacyLineageGraph {
  const index = indexSources(sources, identityLookup);
  const nodesByKey = new Map<string, LegacyLineageNode>();
  const warnings = new Set<string>();

  for (const source of sources) {
    const path = source.path.trim();
    if (!path) continue;
    ensureNode(nodesByKey, path, displayNameForPath(path, source.name), path);
    if (source.incompleteReason) {
      warnings.add(`Could not fully read plasmid note ${path}: ${source.incompleteReason}`);
    }
  }

  for (const source of sources) {
    const childPath = source.path.trim();
    const child = nodesByKey.get(childPath);
    if (!child) continue;

    for (const rawParent of source.parents) {
      const reference = normalizeLegacyLineageReference(rawParent);
      if (!reference) continue;
      const resolution = resolveReference(index, reference);
      const parentKey = resolution.path ?? unresolvedKey(reference, resolution.reason);
      const parent = resolution.path
        ? ensureNode(
            nodesByKey,
            parentKey,
            displayNameForPath(parentKey, ""),
            parentKey,
          )
        : ensureUnresolvedNode(
            nodesByKey,
            parentKey,
            displayNameForReference(reference),
            resolution.reason,
          );

      pushUnique(child.parents, parent.key);
      pushUnique(parent.children, child.key);
      if (resolution.reason === "ambiguous") {
        warnings.add(
          `Ambiguous bare parent reference "${reference}" in ${child.path}; choose an exact folder-qualified path.`,
        );
      } else if (!resolution.path) {
        warnings.add(`Missing parent note: ${reference} (referenced by ${child.path}).`);
      }
    }
  }

  const nodes = [...nodesByKey.values()].map((node) => ({
    ...node,
    parents: [...node.parents],
    children: [...node.children],
  }));
  nodes.sort((a, b) =>
    a.name.localeCompare(b.name)
    || a.path.localeCompare(b.path)
    || a.key.localeCompare(b.key));
  return {
    nodes,
    warnings: [...warnings].sort((a, b) => a.localeCompare(b)),
  };
}

/** Strip wikilink wrappers and display aliases while preserving folders. */
export function normalizeLegacyLineageReference(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .trim();
}

function indexSources(
  sources: readonly LegacyLineageSource[],
  identityLookup?: VaultPathIdentityLookup,
): LegacyReferenceIndex {
  const byPath = new Map<string, string>();
  const byPathWithoutExtension = new Map<string, string>();
  const byAliasSets = new Map<string, Set<string>>();

  for (const source of sources) {
    const path = source.path.trim();
    if (!path) continue;
    byPath.set(path, path);
    byPathWithoutExtension.set(removeMarkdownExtension(path), path);
    addAlias(byAliasSets, basenameWithoutExtension(path), path);
    addAlias(byAliasSets, source.name, path);
  }

  const byAlias = new Map<string, string[]>();
  for (const [alias, paths] of byAliasSets) {
    byAlias.set(alias, [...paths].sort((a, b) => a.localeCompare(b)));
  }
  return { byPath, byPathWithoutExtension, byAlias, identityLookup };
}

function resolveReference(
  index: LegacyReferenceIndex,
  reference: string,
): { path?: string; reason: LegacyUnresolvedReason } {
  if (reference.includes("/")) {
    // A qualified reference is an exact identity claim. The extensionless
    // equivalent is accepted because Obsidian wikilinks commonly omit .md;
    // there is no basename fallback for an unresolved qualified path.
    const exact = index.byPath.get(reference);
    if (exact) return { path: exact, reason: "missing" };
    const withoutExtension = index.byPathWithoutExtension.get(reference);
    if (withoutExtension) return { path: withoutExtension, reason: "missing" };
    return { reason: "missing" };
  }

  const identityCandidates = new Set(index.identityLookup?.(reference) ?? []);
  if (identityCandidates.size === 1) {
    return { path: identityCandidates.values().next().value, reason: "missing" };
  }
  if (identityCandidates.size > 1) return { reason: "ambiguous" };
  const candidates = new Set(index.byAlias.get(aliasKey(reference)) ?? []);
  if (candidates.size === 1) return { path: candidates.values().next().value, reason: "missing" };
  if (candidates.size > 1) return { reason: "ambiguous" };
  return { reason: "missing" };
}

function ensureNode(
  nodesByKey: Map<string, LegacyLineageNode>,
  key: string,
  name: string,
  path: string,
): LegacyLineageNode {
  const existing = nodesByKey.get(key);
  if (existing) return existing;
  const node: LegacyLineageNode = {
    key,
    name,
    path,
    parents: [],
    children: [],
    missing: false,
  };
  nodesByKey.set(key, node);
  return node;
}

function ensureUnresolvedNode(
  nodesByKey: Map<string, LegacyLineageNode>,
  key: string,
  name: string,
  reason: LegacyUnresolvedReason,
): LegacyLineageNode {
  const existing = nodesByKey.get(key);
  if (existing) return existing;
  const node: LegacyLineageNode = {
    key,
    name,
    path: "",
    parents: [],
    children: [],
    missing: true,
    unresolvedReason: reason,
  };
  nodesByKey.set(key, node);
  return node;
}

function unresolvedKey(reference: string, reason: LegacyUnresolvedReason): string {
  // NUL cannot occur in a vault path, keeping unresolved identities disjoint
  // even from a real note named, for example, "missing:parent.md".
  return `\u0000${reason}:${reference}`;
}

function displayNameForPath(path: string, fallbackName: string): string {
  const basename = basenameWithoutExtension(path);
  return basename || fallbackName.trim() || path;
}

function displayNameForReference(reference: string): string {
  return reference.includes("/")
    ? reference
    : basenameWithoutExtension(reference) || reference;
}

function basenameWithoutExtension(path: string): string {
  return removeMarkdownExtension(path).split("/").filter(Boolean).pop() ?? "";
}

function removeMarkdownExtension(path: string): string {
  return path.replace(/\.md$/i, "");
}

function aliasKey(value: string): string {
  return removeMarkdownExtension(normalizeLegacyLineageReference(value)).toLocaleLowerCase();
}

function addAlias(byAlias: Map<string, Set<string>>, value: string, path: string): void {
  const alias = aliasKey(value);
  if (!alias) return;
  const paths = byAlias.get(alias) ?? new Set<string>();
  paths.add(path);
  byAlias.set(alias, paths);
}

function pushUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}
