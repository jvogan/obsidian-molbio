/**
 * notebook-graph-facts.ts - Shared collector that turns vault paths and their
 * frontmatter/activity metadata into NotebookNoteFact[] for notebook-graph.ts.
 *
 * Replaces two near-identical collectors that previously lived in
 * notebook-index-modal.ts (rich, activity-aware) and
 * notebook-graph-modal-bootstrap.ts (lightweight, frontmatter-only). Both
 * call sites now go through this module so the resulting graph is identical
 * for the same vault state.
 *
 * Design constraints:
 *  - Pure-ish: depends only on the Obsidian `App` (vault + metadataCache).
 *    No DOM, no settings, no plugin reference.
 *  - Diagnostic-friendly: surfaces basename collisions and free-form provenance
 *    `source:` labels that older notes written by genbank.ts / derived-notes.ts
 *    used to emit. Those labels are silently dropped from sourceLinks rather
 *    than producing phantom graph nodes.
 *  - Deterministic: identical input → identical output across runs.
 */
import { isVerifiedMsaReview, msaReviewState } from "./vault-metadata";
import { loadSangerReviewEvidenceHashes, sangerReferenceFingerprints } from "./view/sanger-msa/sanger-msa-document";
import type { App, TAbstractFile, TFile } from "obsidian";
import type { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";
import type { NotebookGraphLink, NotebookNoteFact } from "./notebook-graph";
import {
  expandResolvableLineageParentReference,
  extractLineageParentAssertions,
  extractLineageParentReferences,
} from "./plasmid/lineage-canvas";
import {
  PARENT_KEYS,
  SOURCE_KEYS,
  REPORT_KEYS,
  TRACE_KEYS,
  ARTIFACT_KEYS,
  EVIDENCE_KEYS,
  MATERIAL_KEYS,
  PLASMID_LINK_KEYS,
  PROTEIN_KEYS,
  REFERENCE_KEYS,
  STOCK_KEYS,
  PRIMER_KEYS,
  ENTRY_PART_KEYS,
  OUTPUT_PART_KEYS,
  CHILD_LEVEL_KEYS,
  VERIFICATIONS_KEYS,
  BUILT_AGAINST_KEYS,
  looksLikeProvenanceLabel as sharedLooksLikeProvenanceLabel,
} from "./molbio-relation-keys";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { classifyNotebookKind } from "./notebook-classify";
import { isDefaultScopePath, vaultExportRoots } from "./vault-scope";
import { effectiveMolBioNodeState } from "./notebook-bases-metadata";
import { getVaultNoteIndex, noteIdentityKeys } from "./vault-note-index";
import {
  buildVaultPathResolver,
  cleanVaultPathReference,
  normalizeVaultPath,
  unresolvedVaultPath,
  type VaultPathIdentityLookup,
  type VaultPathResolution,
} from "./vault-path-resolver";

export { looksLikeProvenanceLabel } from "./molbio-relation-keys";

/** Activity entry surface read by the rich collector path. */
export interface CollectFactsActivityLike {
  kind?: string;
  metadata?: Record<string, unknown> | undefined;
}

export interface CollectFactsInput {
  /** All notes to consider. Caller controls scope (rows from Notebook Home, OR full vault scan). */
  paths: readonly string[];
  /**
   * Optional broader path set used to seed the path lookup. When the caller
   * filters `paths` (e.g., Notebook Home applying a search), pass the full
   * row list here so wikilinks that point to filtered-out notes still
   * resolve to a real vault path rather than falling through to a
   * provenance-label heuristic.
   */
  lookupPaths?: readonly string[];
  /**
   * Optional pre-built path lookup. When supplied,
   * the collector skips its own `buildPathLookup` call and uses this
   * lookup directly. Used by the incremental delta path
   * (`MolBioGraphIndex.applyDelta`) to amortize lookup construction
   * across many single-file collector calls.
   *
   * MUST be consistent with the same paths the caller would have
   * supplied via `lookupPaths`. Mismatch → wikilink resolution lies
   * silently.
   */
  pathLookup?: PathLookup;
  /** Caller-owned export roots captured from the same vault file snapshot. */
  exportRoots?: ReadonlySet<string>;
  /** Shared Home/Library/Notebook/graph export scope. Defaults to plugin setting. */
  includeExports?: boolean;
  /** Optional rich activity-log feed per path. Notebook Home supplies this; live-graph default is empty. */
  activitiesByPath?: ReadonlyMap<string, ReadonlyArray<CollectFactsActivityLike>>;
  /** Optional row.kind feed per path for shared role inference and kind-aware suppression. */
  kindByPath?: ReadonlyMap<string, string>;
  /** Optional explicit titles per path (Notebook Home rows have these; bootstrap falls back to basename). */
  titleByPath?: ReadonlyMap<string, string>;
  /** Optional authoritative role overrides; otherwise the shared policy derives a role. */
  roleByPath?: ReadonlyMap<string, string>;
  /** Optional explicit states per path. Bootstrap derives from frontmatter; Notebook Home owns this. */
  stateByPath?: ReadonlyMap<string, string>;
  /** Optional explicit tags per path. Bootstrap derives from frontmatter+cache; Notebook Home owns this. */
  tagsByPath?: ReadonlyMap<string, readonly string[]>;
  /**
   * Source-authoritative frontmatter captured by a per-file vault cache.
   * When a path is present in this map, its value wins over the delayed
   * metadataCache projection (including an explicit null for a note whose
   * current source has no frontmatter).
   */
  frontmatterByPath?: ReadonlyMap<string, Record<string, unknown> | null>;
  /** Source-backed note bytes captured with frontmatter during a graph build. */
  contentByPath?: ReadonlyMap<string, string>;
  /** Optional explicit `parents` link list per path (Notebook Home plasmid rows have these). */
  parentLinksByPath?: ReadonlyMap<string, readonly NotebookGraphLink[]>;
}

export interface CollectFactsResult {
  facts: NotebookNoteFact[];
  /** Paths that share a basename (case-insensitive) across folders. Resolution falls through to "no match" rather than guessing. */
  basenameCollisions: { key: string; paths: string[] }[];
  /** Frontmatter `source` values that look like provenance labels (no resolved file) — silently dropped from sourceLinks. */
  ignoredSourceLabels: { path: string; sourceValue: string }[];
}

export interface PathLookupHit {
  file: TFile;
  key: string;
}

export interface PathLookup {
  /** Resolve a wikilink target / bare path / basename to its TFile. Qualified paths fail closed when unmatched. */
  resolveLink(target: string, fromPath?: string): PathLookupHit | null;
  /** Preserve the distinction between missing and ambiguous parent references. */
  resolvePath(target: string): VaultPathResolution;
  /** All collisions detected during build. */
  collisions: { key: string; paths: string[] }[];
  /** Scope used when resolving linked paths through this lookup. */
  includeExports?: boolean;
  /** Update one indexed path without rebuilding the vault-wide maps. */
  addPath?(path: string, file: TFile): void;
  removePath?(path: string): void;
  /** Refresh scope options before applying a path-set delta. */
  setScope?(exportRoots: ReadonlySet<string>, includeExports: boolean): void;
}

// ────────────────────────────────────────────────────────────────────────────
// Path lookup
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a path lookup that prefers exact vault-path matches and only falls
 * back to basename matching when a basename is unique. Collisions are
 * surfaced rather than resolved silently.
 *
 * Resolution rules are shared with the lineage and Relations views.
 */
export function buildPathLookup(
  app: App,
  paths: readonly string[],
  knownExportRoots?: ReadonlySet<string>,
  scope: { includeExports?: boolean; identityLookup?: VaultPathIdentityLookup } = {},
): PathLookup {
  let exportRoots = knownExportRoots ?? vaultExportRoots(app);
  let includeExports = scope.includeExports ?? getVaultNoteIndex(app)?.includeExports ?? false;
  const noteIndex = getVaultNoteIndex(app);
  const filesByPath = new Map<string, TFile>();
  const indexedInScope = new Set<string>();
  // Without the shared note index, read note IDs from the indexed notes'
  // properties so `molbio-parent-ids` joins a note instead of a Missing node.
  let pathsByIdentity: Map<string, string[]> | null = null;
  const propertyIdentityLookup = (reference: string): readonly string[] => {
    if (!pathsByIdentity) {
      pathsByIdentity = new Map();
      for (const [path, file] of filesByPath) {
        const frontmatter = (app.metadataCache.getFileCache(file)?.frontmatter ?? null);
        const isInventory = String(frontmatter?.["molbio-kind"] ?? "").trim().toLowerCase() === "inventory";
        const { molbio, inventory } = noteIdentityKeys(frontmatter, isInventory);
        for (const key of [...molbio, ...inventory]) pathsByIdentity.set(key, [...(pathsByIdentity.get(key) ?? []), path]);
      }
    }
    return pathsByIdentity.get(reference.trim().toLocaleLowerCase()) ?? [];
  };
  const pathResolver = noteIndex
    ? noteIndex.buildPathResolver([])
    : buildVaultPathResolver([], scope.identityLookup ?? propertyIdentityLookup);

  const syncPathScope = (path: string): void => {
    const shouldIndex = filesByPath.has(path)
      && isDefaultScopePath(path, { exportRoots, includeExports });
    const isIndexed = indexedInScope.has(path);
    if (shouldIndex && !isIndexed) {
      pathResolver.addPath(path);
      indexedInScope.add(path);
    } else if (!shouldIndex && isIndexed) {
      pathResolver.removePath(path);
      indexedInScope.delete(path);
    }
  };
  const addPath = (path: string, file: TFile): void => {
    const indexedPath = normalizeVaultPath(file.path || path);
    if (!indexedPath) return;
    filesByPath.set(indexedPath, file);
    pathsByIdentity = null;
    syncPathScope(indexedPath);
  };
  const removePath = (path: string): void => {
    const indexedPath = normalizeVaultPath(path);
    if (!indexedPath) return;
    filesByPath.delete(indexedPath);
    pathsByIdentity = null;
    syncPathScope(indexedPath);
  };

  const lookup: PathLookup = {
    get collisions() {
      return pathResolver.collisions();
    },
    get includeExports() { return includeExports; },
    addPath,
    removePath,
    setScope(nextRoots, nextIncludeExports) {
      const rootsUnchanged = exportRoots.size === nextRoots.size
        && [...exportRoots].every((root) => nextRoots.has(root));
      if (includeExports === nextIncludeExports && rootsUnchanged) return;
      exportRoots = nextRoots;
      includeExports = nextIncludeExports;
      for (const path of filesByPath.keys()) syncPathScope(path);
    },
    resolvePath(target: string): VaultPathResolution {
      const cleaned = stripWikiBrackets(target);
      const file = cleaned.includes("/") || /\.[^./\\]+$/.test(cleaned) ? getFileByPath(app, cleaned) : null;
      if (file && isDefaultScopePath(file.path, { exportRoots, includeExports })) return file.path;
      return pathResolver.resolve(target);
    },
    resolveLink(target: string, _fromPath?: string): PathLookupHit | null {
      const targetPath = stripWikiBrackets(target);
      const direct = targetPath.includes("/") || /\.[^./\\]+$/.test(targetPath) ? getFileByPath(app, targetPath) : null;
      if (direct && isDefaultScopePath(direct.path, { exportRoots, includeExports })) return { file: direct, key: direct.path };
      const resolution = pathResolver.resolve(target);
      if (resolution === "unresolved" || resolution === "ambiguous") return null;
      const file = filesByPath.get(resolution);
      if (!file) return null;
      const cleaned = cleanVaultPathReference(target);
      const key = cleaned.includes("/") || /\.md$/i.test(cleaned)
        ? cleaned
        : basenameLookupKey(cleaned);
      return { file, key };
    },
  };

  const candidatePaths = new Set(paths);
  if (noteIndex) {
    for (const entry of noteIndex.query({ includeExports })) {
      if (entry.file.extension.toLowerCase() === "md") candidatePaths.add(entry.path);
    }
  }
  const seenPaths = new Set<string>();
  for (const raw of candidatePaths) {
    const path = (raw ?? "").trim();
    if (!path || seenPaths.has(path)) continue;
    seenPaths.add(path);
    const file = getFileByPath(app, path);
    if (file) addPath(file.path, file);
  }
  return lookup;
}

// ────────────────────────────────────────────────────────────────────────────
// Fact collector
// ────────────────────────────────────────────────────────────────────────────

/** Resolve only already-listed verification edges; never discover more reviews. */
export async function collectFreshNotebookFacts(app: App, input: CollectFactsInput, cache?: VaultFactsPerFileCache, referenceSources?: ReadonlyMap<string, string>): Promise<CollectFactsResult> {
  const result = collectNotebookFacts(app, input, true);
  const pairs = result.facts.flatMap(fact => [
    ...(fact.verifications ?? []).map(link => [typeof link === "string" ? link : link.path, fact.path] as const),
    ...(fact.builtAgainst ?? []).map(link => [fact.path, typeof link === "string" ? link : link.path] as const),
  ]);
  if (!pairs.length) return result;
  const evidence = await loadSangerReviewEvidenceHashes(app, pairs.map(([review]) => review));
  const fingerprints = new Map<string, ReadonlySet<string>>();
  for (const reference of new Set(pairs.map(([, reference]) => reference))) {
    try {
      const file = app.vault.getAbstractFileByPath(reference) as TFile | null;
      const source = referenceSources?.get(reference) ?? input.contentByPath?.get(reference)
        ?? (file && cache ? (await cache.getOrExtract(app, file, { includeContent: true })).content : file ? await app.vault.read(file) : "") ?? "";
      fingerprints.set(reference, sangerReferenceFingerprints(source, reference));
    } catch { fingerprints.set(reference, new Set()); }
  }
  const fresh = (review: string, reference: string) => isVerifiedMsaReview(app, review, reference,
    undefined, () => fingerprints.get(reference) ?? new Set(), evidence)
    && (!input.frontmatterByPath?.has(review) || isVerifiedMsaReview(app, review, reference,
      input.frontmatterByPath, () => fingerprints.get(reference) ?? new Set(), evidence));
  for (const fact of result.facts) {
    if (fact.verifications) fact.verifications = fact.verifications.filter(link => fresh(typeof link === "string" ? link : link.path, fact.path));
    if (fact.builtAgainst) fact.builtAgainst = fact.builtAgainst.filter(link => fresh(fact.path, typeof link === "string" ? link : link.path));
  }
  return result;
}

export function collectNotebookFacts(app: App, input: CollectFactsInput, includeUncheckedReviews = false): CollectFactsResult {
  const exportRoots = input.exportRoots ?? vaultExportRoots(app);
  const includeExports = input.includeExports ?? getVaultNoteIndex(app)?.includeExports ?? false;
  // Re-use a pre-built lookup when the caller has
  // one. The incremental delta path keeps a cached lookup in the
  // FactsSnapshot, so single-file extract calls don't rebuild the
  // 5k-entry path map each time. Mismatch is the caller's
  // responsibility (see `CollectFactsInput.pathLookup` doc).
  const lookup = input.pathLookup ?? buildPathLookup(app, input.lookupPaths ?? input.paths, exportRoots, { includeExports });
  const facts: NotebookNoteFact[] = [];
  const ignoredSourceLabels: { path: string; sourceValue: string }[] = [];

  for (const rawPath of input.paths) {
    const path = (rawPath ?? "").trim();
    if (!path || !isDefaultScopePath(path, { exportRoots, includeExports })) continue;
    const file = getFileByPath(app, path);
    if (!file) continue;
    const cache = app.metadataCache.getFileCache(file);
    const sourceFrontmatter = input.frontmatterByPath;
    const fm = sourceFrontmatter?.has(path)
      ? sourceFrontmatter.get(path) ?? null
      : (cache?.frontmatter ?? null);
    // Keep quarantine enforcement at the shared collector boundary. Some
    // callers intentionally pass every Markdown path (for example the
    // Visualize hub), while others pre-filter candidates; neither should be
    // able to promote an incomplete repair stub into active graph facts.
    if (isRepairStubFrontmatter(fm) || (hasMsaReviewEvidenceHash(fm)
      && isRepairStubFrontmatter(cache?.frontmatter))) continue;
    const cacheTags = (cache?.tags as { tag: string }[] | undefined) ?? undefined;

    const titleOverride = input.titleByPath?.get(path);
    const roleOverride = input.roleByPath?.get(path);
    const stateOverride = input.stateByPath?.get(path);
    const tagsOverride = input.tagsByPath?.get(path);
    const parentLinkOverride = input.parentLinksByPath?.get(path);
    const rowKind = input.kindByPath?.get(path);

    const role = roleOverride ?? notebookGraphRoleFromFrontmatter(fm, rowKind);
    const state = stateOverride ?? stateFromFrontmatter(fm);
    const tags = tagsOverride
      ? [...tagsOverride]
      : collectTags(fm, cacheTags);
    // An inventory record's display name is its `name:` (the file name is an
    // id such as KanR-stock-1), so a stock node reads as the tube it is.
    const inventoryName = typeof fm?.["molbio-kind"] === "string" && fm["molbio-kind"].trim().toLowerCase() === "inventory"
      ? asString(fm?.name)
      : undefined;
    const title = inventoryName ?? titleOverride ?? asString(fm?.title) ?? file.basename;

    const frontmatterParents = resolveLinks(fm, PARENT_KEYS, lookup);
    const reportParentsFromFrontmatter = rowKind === "operation-report"
      ? frontmatterParents
      : [];
    const sourceContent = input.contentByPath?.get(path);
    const lineageParentReferences = extractLineageParentReferences({
      path,
      frontmatter: fm ?? undefined,
      content: sourceContent ?? "",
    });
    const lineageParentResolution = resolveLineageParents(lineageParentReferences, path, lookup);
    const lineageParents = lineageParentResolution.links;
    const parentAssertions = extractLineageParentAssertions({ path, frontmatter: fm ?? undefined, content: sourceContent ?? "" });
    for (const link of lineageParents) {
      // Body-link parents have no asserting key; leave the field absent rather than undefined.
      const frontmatterKey = parentAssertions.find((assertion) =>
        expandResolvableLineageParentReference(assertion.reference, (ref) => lookup.resolvePath(ref))
          .some((candidate) => lookup.resolvePath(candidate) === link.path),
      )?.frontmatterKey;
      if (frontmatterKey) link.frontmatterKey = frontmatterKey;
    }
    const lineageParentPaths = new Set(lineageParents.map((parent) => parent.path));
    const sourceFromKeys = resolveSourceLinks(
      fm,
      SOURCE_KEYS,
      lookup,
      path,
      ignoredSourceLabels,
    );
    // Kind-aware suppression: plasmid + operation-report rows do NOT include
    // frontmatterParents in sourceLinks (they belong to `parents`/`reports`).
    const includeParentsAsSources = rowKind !== "plasmid" && rowKind !== "operation-report";
    const sourceLinks = uniqueGraphLinks([
      ...sourceFromKeys,
      ...(includeParentsAsSources
        ? frontmatterParents.filter((parent) => !lineageParentPaths.has(parent.path))
        : []),
    ]);

    const reports = uniqueGraphLinks([
      ...reportParentsFromFrontmatter,
      ...resolveLinks(fm, REPORT_KEYS, lookup),
      ...activityLinks(input.activitiesByPath?.get(path), ["outputNotePath", "reportPath"], lookup, "report"),
      ...activityLinks(input.activitiesByPath?.get(path), ["provenancePath"], lookup, "evidence"),
    ]);

    const traces = uniqueGraphLinks(resolveLinks(fm, TRACE_KEYS, lookup, "trace"));
    const artifacts = uniqueGraphLinks(resolveLinks(fm, ARTIFACT_KEYS, lookup, "artifact"));
    const evidence = uniqueGraphLinks([
      ...resolveLinks(fm, EVIDENCE_KEYS, lookup, "evidence"),
      ...resolveLinks(fm, MATERIAL_KEYS, lookup, "material"),
    ]);
    const references = uniqueGraphLinks(resolveLinks(fm, REFERENCE_KEYS, lookup, "reference"));
    const proteins = uniqueGraphLinks(resolveLinks(fm, PROTEIN_KEYS, lookup, "protein"));
    const stocks = uniqueGraphLinks(resolveLinks(fm, STOCK_KEYS, lookup, "stock"));
    const plasmidLinks = uniqueGraphLinks(resolveLinks(fm, PLASMID_LINK_KEYS, lookup, "stock"));
    const primers = uniqueGraphLinks(resolveLinks(fm, PRIMER_KEYS, lookup, "primer"));
    const entryParts = uniqueGraphLinks(resolveLinks(fm, ENTRY_PART_KEYS, lookup, "entry-part"));
    const outputParts = uniqueGraphLinks(resolveLinks(fm, OUTPUT_PART_KEYS, lookup, "output-part"));
    const childLevels = uniqueGraphLinks(resolveLinks(fm, CHILD_LEVEL_KEYS, lookup, "child-level"));
    // Unchecked links are candidates only inside the async collector; they
    // never reach graph facts until fresh metadata and source bytes agree.
    const currentReview = (review: string, reference: string): boolean => {
      const state = msaReviewState(app, review, reference, input.frontmatterByPath);
      return state === "verified" || (includeUncheckedReviews && state === "unchecked");
    };
    const verifications = uniqueGraphLinks(resolveLinks(fm, VERIFICATIONS_KEYS, lookup, "verification"))
      .filter((link) => currentReview(link.path, path));
    const secondaryBuiltAgainstKeys = fm
      ? Object.keys(fm).filter((key) => /^molbio-msa-review-block-\d+-reference-path$/.test(key)).sort()
      : [];
    const builtAgainst = uniqueGraphLinks(resolveLinks(fm, [...BUILT_AGAINST_KEYS, ...secondaryBuiltAgainstKeys], lookup, "verification"))
      .filter((link) => currentReview(path, link.path));
    const bodyLinks = collectBodyLinks(
      app,
      file,
      cache,
      lookup,
      exportRoots,
      sourceContent,
      new Set(lineageParentReferences.map((reference) => cleanVaultPathReference(reference).toLowerCase())),
    );

    const parents = parentLinkOverride
      ? uniqueGraphLinks([...parentLinkOverride])
      : lineageParents;

    const declaredKind = asString(fm?.["molbio-kind"]);
    facts.push({
      path,
      ...(declaredKind ? { kind: declaredKind } : {}),
      title,
      role,
      state,
      tags,
      parents,
      sourceLinks,
      reports,
      traces,
      artifacts,
      evidence,
      references,
      proteins,
      stocks,
      plasmidLinks,
      primers,
      entryParts,
      outputParts,
      childLevels,
      verifications,
      builtAgainst,
      bodyLinks,
      ...(lineageParentResolution.warnings.length > 0
        ? { warnings: lineageParentResolution.warnings }
        : {}),
    });
  }

  facts.sort((a, b) => a.path.localeCompare(b.path));
  ignoredSourceLabels.sort((a, b) => a.path.localeCompare(b.path) || a.sourceValue.localeCompare(b.sourceValue));

  return {
    facts,
    basenameCollisions: lookup.collisions,
    ignoredSourceLabels,
  };
}

function collectBodyLinks(
  app: App,
  file: TFile,
  cache: ReturnType<App["metadataCache"]["getFileCache"]>,
  lookup: PathLookup,
  exportRoots: ReadonlySet<string>,
  sourceContent?: string,
  lineageParentReferences: ReadonlySet<string> = new Set(),
): NotebookGraphLink[] {
  // Markdown-style internal links count too: Obsidian writes them when the
  // "Use [[Wikilinks]]" setting is off. The cache holds no external URLs.
  // Source-backed wikilinks cover the interval before MetadataCache has
  // reparsed an external or vault-level edit.
  const links = [...(cache?.links ?? []), ...(cache?.embeds ?? [])]
    .map((entry) => entry.link);
  if (sourceContent !== undefined) links.push(...bodyWikilinkTargets(sourceContent));
  const out: NotebookGraphLink[] = [];
  const seen = new Set<string>();
  for (const rawTarget of links) {
    const target = stripWikiBrackets(rawTarget).split(/[\^#]/, 1)[0].trim();
    if (!target) continue;
    if (lineageParentReferences.has(cleanVaultPathReference(target).toLowerCase())) continue;
    // The metadata cache resolves aliases and relative links using Obsidian's
    // own rules. The lookup fallback supports headless hosts without that API.
    const resolved = app.metadataCache.getFirstLinkpathDest
      ? app.metadataCache.getFirstLinkpathDest(target, file.path)
      : lookup.resolveLink(target, file.path)?.file;
    if (!resolved || resolved.extension !== "md" || !isDefaultScopePath(resolved.path, { exportRoots, includeExports: lookup.includeExports })
      || resolved.path === file.path || seen.has(resolved.path)) continue;
    seen.add(resolved.path);
    out.push({ path: resolved.path, kind: "wikilink" });
  }
  return out;
}

function hasMsaReviewEvidenceHash(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm) return false;
  const top = fm["molbio-msa-review-evidence-hash"];
  if (typeof top === "string" ? top.trim().length > 0 : Boolean(top)) return true;
  return Object.keys(fm).some((key) => {
    if (!/^molbio-msa-review-block-\d+-evidence-hash$/.test(key)) return false;
    const value = fm[key];
    return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
  });
}

function resolveLineageParents(
  parents: readonly string[],
  fromPath: string,
  lookup: PathLookup,
): { links: NotebookGraphLink[]; warnings: string[] } {
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const wikiProtected = new Set(
    parents
      .filter((parent) => parent.includes("[["))
      .map((parent) => cleanVaultPathReference(parent).toLowerCase()),
  );
  const expanded = parents.flatMap((parent) =>
    wikiProtected.has(cleanVaultPathReference(parent).toLowerCase())
      ? [parent]
      : expandResolvableLineageParentReference(parent, (ref) => lookup.resolvePath(ref)),
  );
  const links = expanded.flatMap((parent) => {
    const resolution = lookup.resolvePath(parent);
    if (resolution === "ambiguous") {
      const warning = `Ambiguous lineage parent ${parent} in ${fromPath}; use a vault path.`;
      if (!seenWarnings.has(warning)) {
        seenWarnings.add(warning);
        warnings.push(warning);
      }
      return [];
    }
    if (resolution === "unresolved") {
      const path = unresolvedVaultPath(parent);
      return path ? [{ path, title: path.split("/").pop()?.replace(/\.md$/i, "") }] : [];
    }
    const hit = lookup.resolveLink(parent, fromPath);
    return hit ? [{ path: hit.file.path, title: hit.file.basename, exists: true }] : [];
  });
  return { links: uniqueGraphLinks(links), warnings };
}

function bodyWikilinkTargets(source: string): string[] {
  const frontmatter = source.match(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  let body = frontmatter ? source.slice(frontmatter[0].length) : source;
  body = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^ {0,3}```[^\n]*\r?\n[\s\S]*?^ {0,3}```[ \t]*$/gm, "")
    .replace(/(`+)[^`\n]*?\1/g, "");
  const out: string[] = [];
  for (const match of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1].split("|")[0].trim();
    if (target) out.push(target);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Source / link resolution
// ────────────────────────────────────────────────────────────────────────────

function resolveSourceLinks(
  fm: Record<string, unknown> | null,
  keys: readonly string[],
  lookup: PathLookup,
  fromPath: string,
  ignored: { path: string; sourceValue: string }[],
): NotebookGraphLink[] {
  if (!fm) return [];
  const out: NotebookGraphLink[] = [];
  for (const key of keys) {
    const value = fm[key];
    for (const candidate of toSourceCandidates(value, lookup)) {
      const link = oneLinkFromCandidate(candidate, lookup);
      if (link) {
        out.push({ ...link, frontmatterKey: key });
      } else if (sharedLooksLikeProvenanceLabel(candidate)) {
        ignored.push({ path: fromPath, sourceValue: candidate.trim() });
      }
      // Else: silently drop (e.g. empty strings, dot-only chunks).
    }
  }
  return out;
}

function toSourceCandidates(value: unknown, lookup: PathLookup): string[] {
  if (value == null) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    const isSingleLink = trimmed.includes("[[")
      ? /^\[\[[^[\]]+\]\]$/.test(trimmed)
      : !trimmed.includes("|") && !/#[^]*[,;\n]/.test(trimmed);
    if (trimmed && isSingleLink && lookup.resolvePath(stripWikiBrackets(trimmed)) !== "unresolved") {
      return [trimmed];
    }
    return splitLinkList(value).map((part) => part.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => toSourceCandidates(entry, lookup));
  }
  if (typeof value === "object") {
    const raw = value as Record<string, unknown>;
    const target = asString(raw.path)
      ?? asString(raw.target)
      ?? asString(raw.file)
      ?? asString(raw.note)
      ?? asString(raw.name)
      ?? asString(raw.artifact)
      ?? asString(raw.filename);
    return target ? [target] : [];
  }
  return [];
}

function oneLinkFromCandidate(candidate: string, lookup: PathLookup): NotebookGraphLink | null {
  const cleaned = stripWikiBrackets(candidate);
  if (!cleaned) return null;
  const hit = lookup.resolveLink(cleaned);
  if (hit) {
    return { path: hit.file.path, title: hit.file.basename, exists: true };
  }
  // Path-shaped strings (contain `/`) become unresolved-but-graph-worthy
  // links so the engine can warn about missing notes. Provenance labels
  // are filtered out earlier.
  if (cleaned.includes("/")) {
    return {
      path: cleaned,
      title: cleaned.split("/").pop()?.replace(/\.[^.]+$/, ""),
    };
  }
  return null;
}

function resolveLinks(
  fm: Record<string, unknown> | null,
  keys: readonly string[],
  lookup: PathLookup,
  kind?: string,
): NotebookGraphLink[] {
  if (!fm) return [];
  const out: NotebookGraphLink[] = [];
  for (const key of keys) {
    // Older trace notes stored a sequence record name here. Prefer the
    // recorded path or ID, while retaining name resolution for legacy notes.
    let value = fm[key];
    if (key === "molbio-verification-reference") {
      value = asString(fm.sanger_compared_to)
        ?? (asString(fm["molbio-verification-reference-id"]) && lookup.resolveLink(String(fm["molbio-verification-reference-id"]))?.file.path)
        ?? value;
    }
    for (const link of toLinks(value, lookup, kind)) {
      out.push({ ...link, frontmatterKey: key });
    }
  }
  return out;
}

function hasMatchingWikiClose(value: string, openIndex: number): boolean {
  const closeIndex = value.indexOf("]]", openIndex + 2);
  if (closeIndex < 0) return false;
  const nextOpenIndex = value.indexOf("[[", openIndex + 2);
  return nextOpenIndex < 0 || closeIndex < nextOpenIndex;
}

function splitLinkList(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWiki = false;
  for (let i = 0; i < value.length; i++) {
    if (!inWiki && value[i] === "[" && value[i + 1] === "[" && hasMatchingWikiClose(value, i)) {
      if (current.trim().endsWith("]]")) {
        out.push(current.trim());
        current = "";
      }
      inWiki = true;
      current += "[[";
      i++;
      continue;
    }
    if (inWiki && value[i] === "]" && value[i + 1] === "]") {
      inWiki = false;
      current += "]]";
      i++;
      continue;
    }
    if (!inWiki && (value[i] === "," || value[i] === ";" || value[i] === "\n")) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += value[i];
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function toLinks(value: unknown, lookup: PathLookup, kind?: string): NotebookGraphLink[] {
  if (value == null) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    const isSingleLink = trimmed.includes("[[")
      ? /^\[\[[^[\]]+\]\]$/.test(trimmed)
      : !trimmed.includes("|") && !/#[^]*[,;\n]/.test(trimmed);
    if (trimmed && isSingleLink && lookup.resolvePath(stripWikiBrackets(trimmed)) !== "unresolved") {
      const exact = objectishLink(trimmed, lookup, kind);
      return exact ? [exact] : [];
    }
    return splitLinkList(value)
      .map((part) => objectishLink(part, lookup, kind))
      .filter((link): link is NotebookGraphLink => link !== null);
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => toLinks(entry, lookup, kind));
  }
  if (typeof value === "object") {
    const raw = value as Record<string, unknown>;
    const bound = asString(raw.path)
      ?? asString(raw.target)
      ?? asString(raw.file)
      ?? asString(raw.note);
    // A saved primer record (it has bases) links only to the note it binds.
    // Its name, or a free-text note, names no note, so neither reads as missing.
    if (kind === "primer" && asString(raw.sequence)
      && !(bound && (/^\[\[|\/|\.md$/i.test(bound) || lookup.resolveLink(stripWikiBrackets(bound))))) return [];
    const target = bound
      ?? asString(raw.name)
      ?? asString(raw.artifact)
      ?? asString(raw.filename);
    if (!target) return [];
    const linkKind = asString(raw.kind) ?? asString(raw.type) ?? kind;
    const label = asString(raw.label) ?? asString(raw.relation);
    const link = objectishLink(target, lookup, linkKind, label);
    return link ? [link] : [];
  }
  return [];
}

function objectishLink(
  raw: string,
  lookup: PathLookup,
  kind?: string,
  label?: string | null,
): NotebookGraphLink | null {
  const cleaned = stripWikiBrackets(raw);
  if (!cleaned) return null;
  const resolution = lookup.resolvePath(cleaned);
  if (resolution === "ambiguous") {
    return {
      path: cleaned,
      title: cleaned.split("/").pop()?.replace(/\.[^.]+$/, ""),
      kind,
      label: label ?? undefined,
      ambiguous: true,
    };
  }
  const hit = lookup.resolveLink(cleaned);
  if (hit) {
    return {
      path: hit.file.path,
      exists: true,
      title: hit.file.basename,
      kind,
      label: label ?? undefined,
    };
  }
  const path = resolution === "unresolved"
    ? (/^[a-z][a-z\d+.-]*:\/\//i.test(cleaned) || /\.[^./\\]+$/.test(cleaned) ? cleaned : unresolvedVaultPath(cleaned))
    : resolution;
  return {
    path,
    title: path.split("/").pop()?.replace(/\.[^.]+$/, ""),
    kind,
    label: label ?? undefined,
  };
}

function activityLinks(
  entries: ReadonlyArray<CollectFactsActivityLike> | undefined,
  keys: readonly string[],
  lookup: PathLookup,
  kind: "report" | "evidence" | "trace" | "artifact",
): NotebookGraphLink[] {
  if (!entries || entries.length === 0) return [];
  const out: NotebookGraphLink[] = [];
  for (const entry of entries) {
    const meta = entry.metadata;
    if (!meta) continue;
    for (const key of keys) {
      const value = meta[key];
      if (typeof value !== "string" || !value.trim()) continue;
      const link = objectishLink(value, lookup, kind);
      if (link) out.push(link);
    }
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Frontmatter helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Resolve the role used by both the live Knowledge Graph and Notebook Canvas.
 *
 * Explicit graph-specific fields retain their historical precedence. The
 * canonical Bases projection is next, so app-created research records keep
 * their typed role without overriding an intentional graph-specific choice.
 * Remaining inference preserves the prior kind and research-kind behavior.
 */
export function notebookGraphRoleFromFrontmatter(
  fm: Record<string, unknown> | null,
  rowKind?: string | null,
): string {
  const explicit = asString(fm?.["molbio-graph-role"])
    ?? asString(fm?.["molbio-role"])
    ?? asString(fm?.["molbio-node-role"]);
  if (explicit) return explicit;

  // Notebook Home has a richer row classification than a direct vault scan.
  // Use it when supplied; direct scans retain their established frontmatter
  // inference below.
  const rowKindRole = notebookRowKindGraphRole(rowKind);
  if (rowKindRole) return rowKindRole;

  if (!fm) return "note";
  // Kind-aware role mapping for primer + stock so the
  // standalone Notebook Graph chip-filter offers a "Primer" / "Stock"
  // facet instead of bucketing them all under "note". Connections Center
  // already reaches the same conclusion via the inferred-role pathway, so
  // this lines up the two surfaces.
  const kind = classifyNotebookKind({ frontmatter: fm });
  if (kind === "primer-library") return "primer";
  if (kind === "plasmid") return "construct";
  if (kind === "operation-report") return "report";
  if (kind === "protein") return "protein";
  if (kind === "project") return "project";
  if (kind === "experiment" || kind === "protocol") return kind;
  const rawKind = asString(fm["molbio-kind"])?.toLowerCase();
  if (rawKind === "part" || rawKind === "assembly-level" || rawKind === "primer") return rawKind;
  if (rawKind === "stock" || kind === "inventory" || rawKind === "plasmid-stock") return "stock";
  const researchKind = asString(fm["molbio-research-kind"]);
  if (researchKind === "eln-sync") return "import-export";
  if (researchKind === "article") return "source";
  if (researchKind === "material" || researchKind === "sample") return "material";
  if (researchKind === "experiment") return "experiment";
  if (researchKind === "project") return "project";
  if (researchKind === "dataset" || researchKind === "result") return "evidence";
  if (researchKind === "artifact") return "artifact";
  if (fm["molbio-protein-note"]) return "construct";
  if (fm["molbio-operation"]) return "report";
  if (asString(fm.kind) === "protein") return "protein";
  if (fm["molbio-features"] != null || fm["molbio-length"] != null) return "construct";
  return "note";
}

function notebookRowKindGraphRole(kind: string | null | undefined): string | null {
  switch (kind?.trim().toLowerCase()) {
    case "plasmid": return "construct";
    case "primer-library": return "primer";
    case "project": return "project";
    case "operation-report": return "report";
    case "trace": return "trace";
    case "protein": return "protein";
    case "cloning-canvas": return "analysis";
    case "experiment": return "experiment";
    case "protocol": return "protocol";
    default: return null;
  }
}

function stateFromFrontmatter(fm: Record<string, unknown> | null): string {
  return effectiveMolBioNodeState(fm);
}

function collectTags(
  fm: Record<string, unknown> | null,
  cacheTags: { tag: string }[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const fmTags = fm?.tags;
  if (typeof fmTags === "string") {
    for (const tag of fmTags.split(/[,\s]+/)) {
      const cleaned = tag.replace(/^#/, "").trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  } else if (Array.isArray(fmTags)) {
    for (const tag of fmTags) {
      if (typeof tag !== "string") continue;
      const cleaned = tag.replace(/^#/, "").trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  for (const tag of cacheTags ?? []) {
    const cleaned = (tag.tag ?? "").replace(/^#/, "").trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function uniqueGraphLinks(links: readonly NotebookGraphLink[]): NotebookGraphLink[] {
  const seen = new Set<string>();
  const out: NotebookGraphLink[] = [];
  for (const link of links) {
    if (!link || !link.path) continue;
    const dedupe = `${link.path}${link.kind ?? ""}${link.label ?? ""}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push(link);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// String / key utilities
// ────────────────────────────────────────────────────────────────────────────

function getFileByPath(app: App, rawPath: string): TFile | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const direct = app.vault.getAbstractFileByPath(trimmed);
  if (direct && isFile(direct)) return direct;
  // Try with .md appended for bare names.
  if (!/\.[a-z0-9]+$/i.test(trimmed)) {
    const withMd = app.vault.getAbstractFileByPath(`${trimmed}.md`);
    if (withMd && isFile(withMd)) return withMd;
  }
  return null;
}

function isFile(value: TAbstractFile | null): value is TFile {
  if (!value || typeof value !== "object") return false;
  const obj: { extension?: unknown; basename?: unknown; path?: unknown } = value;
  return typeof obj.path === "string" && typeof obj.basename === "string" && typeof obj.extension === "string";
}

function stripWikiBrackets(value: string): string {
  let cleaned = (value ?? "")
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .trim();
  // Heading/block fragments belong to an Obsidian link, not its vault path.
  // Preserve URL fragments: external URLs are never basename-resolved.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/#.*$/, "").trim();
  }
  return cleaned;
}

/**
 * Basename key for fallback lookup. Strips ONLY `.md` so that other
 * extensions (`.canvas`, `.json`, `.png`) do not collapse into the same key
 * as their markdown siblings.
 */
function basenameLookupKey(value: string): string {
  const cleaned = stripWikiBrackets(value);
  if (!cleaned) return "";
  const last = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
  const stripped = last.replace(/\.md$/i, "");
  return stripped.toLowerCase();
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}
