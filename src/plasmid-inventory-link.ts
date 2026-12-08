/**
 * plasmid-inventory-link.ts — Pure plasmid ↔ inventory linkage helpers.
 *
 * Companion to `notebook-inventory.ts`. Where that engine owns the registry
 * itself, this module owns the bidirectional pointer between a plasmid note
 * and the inventory items that physically embody copies of it:
 *
 *   - Inventory item with `kind: plasmid-stock` carries a `plasmidPath:`
 *     frontmatter field pointing at a plasmid note.
 *   - Plasmid note frontmatter carries `inventory-stocks: [id1, id2, ...]`
 *     listing the inventory item ids that represent physical stocks.
 *
 * The two sides can drift (an inventory note edited outside Obsidian, a
 * plasmid renamed without its stocks being updated, etc.). This module
 * exposes:
 *
 *   - `buildPlasmidStockLinks` — group inventory items by plasmid path so
 *     plasmid views can show their stocks at a glance.
 *   - `computeInventoryStocksFrontmatter` — produce the canonical sorted /
 *     deduplicated array a plasmid note should carry.
 *   - `validatePlasmidLink` — sanity-check a single inventory item's
 *     plasmidPath against the known set of plasmid paths.
 *   - `buildInventoryDriftReport` — three-way mismatch surface
 *     (broken plasmidPath references, orphaned plasmid-stocks, plasmid
 *     notes claiming inventory ids that don't exist).
 *
 * Pure module — no Obsidian APIs, no DOM, no fs. The caller (HTTP bridge,
 * MCP tool, modal) supplies parsed `InventoryItem[]` (typically from
 * `buildInventoryIndex`) plus parsed plasmid frontmatter, and consumes the
 * structured result.
 */

import {
  normalizeInventoryIdentity,
  type InventoryItem,
  type InventoryItemKind,
} from "./notebook-inventory";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface PlasmidStockLink {
  /** Plasmid note path. */
  plasmidPath: string;
  /** Inventory items linked to this plasmid (any kind, but typically plasmid-stock). */
  stocks: ReadonlyArray<{ id: string; path: string; status?: string }>;
  warnings: string[];
}

export interface PlasmidLinkValidation {
  ok: boolean;
  error?: string;
  warning?: string;
}

/**
 * Resolve an inventory-stock frontmatter entry to its stable inventory id.
 *
 * Historical plasmid notes may store backlinks as Obsidian wikilinks (for
 * example `[[Inventory/PL-1.md|freezer stock]]`) even though current writers
 * store plain ids.  Only wikilinks are path-collapsed: a plain stable id is
 * preserved verbatim because inventory ids are allowed to contain `/`.
 */
export function inventoryStockIdFromReference(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  const wiki = trimmed.match(/^\[\[([\s\S]*?)\]\]$/);
  if (!wiki) return trimmed;

  const target = wiki[1]
    .split("|", 1)[0]
    .split("#", 1)[0]
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/g, "");
  if (!target) return "";
  const basename = target.slice(target.lastIndexOf("/") + 1);
  return basename.replace(/\.md$/i, "").trim();
}

/**
 * Explicit outcome of resolving a reciprocal inventory → plasmid reference.
 * A caller must only write the reverse `inventory-stocks` pointer for
 * `unique`; all other states are actionable diagnostics, not fallbacks.
 */
export type PlasmidLinkResolutionState =
  | "unique"
  | "not-found"
  | "ambiguous"
  | "not-a-plasmid"
  | "identity-conflict";

/** Minimal, JSON-friendly candidate shape shared by UI, bridge, and tests. */
export interface PlasmidLinkCandidate {
  /** Canonical vault-relative note path. */
  path: string;
  /** Stable plasmid id (frontmatter is authoritative when present). */
  id?: string;
  /** Optional basename supplied by a prebuilt index. */
  basename?: string;
  /** Set by a parser/index when the note is known not to be a plasmid. */
  valid?: boolean;
  /** Alias accepted for adapters that expose parse state explicitly. */
  parsed?: boolean;
  /** Parsed plasmid object, when the caller has one available. */
  plasmid?: unknown;
  /** Explicit parser/type discriminator used by some adapters. */
  isPlasmid?: boolean;
  kind?: string;
  /** Stable-id collision or other identity diagnostic from an index. */
  identityConflict?: boolean | object;
}

export interface PlasmidLinkSelector {
  /** Stable id takes precedence over every human-readable alias. */
  plasmidId?: string;
  /** Exact canonical vault path. */
  path?: string;
  /** Basename alias; accepted only when one valid plasmid remains. */
  basename?: string;
}

export interface PlasmidLinkResolution<T extends PlasmidLinkCandidate> {
  state: PlasmidLinkResolutionState;
  /** Present only for `unique`. */
  target?: T;
  /** All candidates relevant to the selected selector, sorted by path. */
  matches: T[];
  /** Canonical path duplicated here for consumers that only serialize results. */
  canonicalPath?: string;
  message: string;
}

/**
 * Resolve a plasmid selector without ever choosing the first matching note.
 * Stable ids are authoritative, exact paths are canonical, and basenames are
 * deliberately a last-resort alias. Invalid/non-plasmid candidates are
 * excluded from basename uniqueness but reported as `not-a-plasmid` when no
 * valid candidate remains. Duplicate stable ids surface as
 * `identity-conflict`, even when a basename happens to identify one member.
 */
export function resolvePlasmidTarget<T extends PlasmidLinkCandidate>(
  candidates: readonly T[],
  selector: PlasmidLinkSelector | string | null | undefined,
): PlasmidLinkResolution<T> {
  const safeCandidates = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate): candidate is T => Boolean(candidate && typeof candidate === "object"))
    .map((candidate) => candidate)
    .sort((a, b) => normalizePath(a.path).localeCompare(normalizePath(b.path)));
  const query = normalizePlasmidSelector(selector);
  const byId = new Map<string, T[]>();
  for (const candidate of safeCandidates) {
    const id = candidateStableId(candidate);
    if (!id) continue;
    const bucket = byId.get(id);
    if (bucket) bucket.push(candidate);
    else byId.set(id, [candidate]);
  }

  if (query.plasmidId) {
    const matches = byId.get(query.plasmidId) ?? [];
    if (matches.length === 0) return resolution("not-found", matches, `No plasmid has stable id "${query.plasmidId}".`);
    if (hasIdentityConflict(matches, byId)) {
      return resolution("identity-conflict", matches, `Stable plasmid id "${query.plasmidId}" is claimed by multiple notes.`);
    }
    const valid = matches.filter(isValidPlasmidCandidate);
    if (valid.length === 1) return resolution("unique", valid, `Resolved stable plasmid id "${query.plasmidId}".` , valid[0]);
    if (valid.length > 1) return resolution("ambiguous", valid, `Multiple valid plasmids have stable id "${query.plasmidId}".`);
    return resolution("not-a-plasmid", matches, `Note claiming stable id "${query.plasmidId}" is not a valid plasmid.`);
  }

  if (query.path) {
    const queryIdentity = normalizePlasmidPathIdentity(query.path);
    const matches = safeCandidates.filter(
      (candidate) => normalizePlasmidPathIdentity(candidate.path) === queryIdentity,
    );
    if (matches.length === 0) return resolution("not-found", matches, `No plasmid note exists at "${query.path}".`);
    if (hasIdentityConflict(matches, byId)) {
      return resolution("identity-conflict", matches, `Plasmid note "${query.path}" has an identity conflict.`);
    }
    const valid = matches.filter(isValidPlasmidCandidate);
    if (valid.length === 1) return resolution("unique", valid, `Resolved canonical plasmid path "${query.path}".`, valid[0]);
    if (valid.length > 1) return resolution("ambiguous", valid, `Multiple candidates claim canonical plasmid path "${query.path}".`);
    return resolution("not-a-plasmid", matches, `Note at "${query.path}" is not a valid plasmid.`);
  }

  if (query.basename) {
    const matches = safeCandidates.filter((candidate) => candidateBasename(candidate).toLowerCase() === query.basename);
    if (matches.length === 0) return resolution("not-found", matches, `No plasmid basename matches "${query.basename}".`);
    const valid = matches.filter(isValidPlasmidCandidate);
    if (valid.length === 0) return resolution("not-a-plasmid", matches, `Basename "${query.basename}" does not identify a valid plasmid.`);
    if (hasIdentityConflict(valid, byId)) {
      return resolution("identity-conflict", valid, `A plasmid matching basename "${query.basename}" has an identity conflict.`);
    }
    if (valid.length > 1) return resolution("ambiguous", valid, `Basename "${query.basename}" matches multiple valid plasmids.`);
    return resolution("unique", valid, `Resolved unique plasmid basename "${query.basename}".`, valid[0]);
  }

  return resolution("not-found", [], "A stable plasmid id, canonical path, or basename is required.");
}

/** Alias kept explicit for callers that describe this operation as a reference resolver. */
export const resolvePlasmidReference = resolvePlasmidTarget;

function resolution<T extends PlasmidLinkCandidate>(
  state: PlasmidLinkResolutionState,
  matches: T[],
  message: string,
  target?: T,
): PlasmidLinkResolution<T> {
  return {
    state,
    matches: [...matches].sort((a, b) => normalizePath(a.path).localeCompare(normalizePath(b.path))),
    ...(target ? { target, canonicalPath: normalizePath(target.path) } : {}),
    message,
  };
}

function normalizePlasmidSelector(selector: PlasmidLinkSelector | string | null | undefined): Required<Pick<PlasmidLinkSelector, "plasmidId" | "path" | "basename">> {
  if (typeof selector === "string") {
    const value = selector.trim();
    return { plasmidId: "", path: value.includes("/") ? normalizePath(value) : "", basename: value.includes("/") ? "" : normalizeBasename(value) };
  }
  const input = selector && typeof selector === "object" ? selector : {};
  const plasmidId = normalizeId(input.plasmidId);
  const path = normalizePath(input.path);
  const basename = normalizeBasename(input.basename);
  return { plasmidId, path, basename };
}

function normalizeId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizePath(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\\/g, "/").replace(/^\.\//, "") : "";
}

/** Cross-platform identity for a canonical vault-relative plasmid path. */
export function normalizePlasmidPathIdentity(value: unknown): string {
  return normalizePath(value).normalize("NFC").toLocaleLowerCase("en-US");
}

export function samePlasmidPathIdentity(left: unknown, right: unknown): boolean {
  const leftIdentity = normalizePlasmidPathIdentity(left);
  return leftIdentity === normalizePlasmidPathIdentity(right);
}

function normalizeBasename(value: unknown): string {
  const raw = normalizePath(value);
  const stem = raw.split("/").pop() ?? raw;
  return stem.replace(/\.md$/i, "").trim().toLowerCase();
}

function candidateStableId(candidate: PlasmidLinkCandidate): string {
  return normalizeId(candidate.id);
}

function candidateBasename(candidate: PlasmidLinkCandidate): string {
  const explicit = normalizeBasename(candidate.basename);
  if (explicit) return explicit;
  return normalizeBasename(candidate.path);
}

function isValidPlasmidCandidate(candidate: PlasmidLinkCandidate): boolean {
  if (candidate.valid === false || candidate.parsed === false || candidate.isPlasmid === false) return false;
  if (typeof candidate.kind === "string" && candidate.kind.trim() && candidate.kind.trim().toLowerCase() !== "plasmid") return false;
  if (candidate.valid === true || candidate.parsed === true || candidate.isPlasmid === true) return true;
  if (candidate.plasmid === undefined) return true;
  const plasmid = candidate.plasmid;
  if (!plasmid || typeof plasmid !== "object") return false;
  const record = plasmid as Record<string, unknown>;
  return typeof record.name === "string"
    && typeof record.length === "number"
    && Number.isFinite(record.length)
    && Array.isArray(record.features);
}

function hasIdentityConflict<T extends PlasmidLinkCandidate>(matches: readonly T[], byId: ReadonlyMap<string, T[]>): boolean {
  for (const candidate of matches) {
    if (candidate.identityConflict) return true;
    const id = candidateStableId(candidate);
    if (id && (byId.get(id)?.length ?? 0) > 1) return true;
  }
  return false;
}

export interface InventoryPlasmidLinkChange {
  itemId: string;
  oldPlasmidPath?: string;
  newPlasmidPath?: string;
  removeFrom?: string;
  addTo?: string;
}

/**
 * Return the managed reverse-link work required by a forward-link edit.
 * Keeping this as a pure diff prevents relink/unlink callers from forgetting
 * the old target when they add the new target.
 */
export function diffInventoryPlasmidLink(
  itemId: string,
  oldPlasmidPath?: string,
  newPlasmidPath?: string,
): InventoryPlasmidLinkChange | null {
  const id = typeof itemId === "string" ? itemId.trim() : "";
  const oldPath = typeof oldPlasmidPath === "string" ? oldPlasmidPath.trim() : "";
  const newPath = typeof newPlasmidPath === "string" ? newPlasmidPath.trim() : "";
  if (!id || samePlasmidPathIdentity(oldPath, newPath)) return null;
  const result: InventoryPlasmidLinkChange = { itemId: id };
  if (oldPath) {
    result.oldPlasmidPath = oldPath;
    result.removeFrom = oldPath;
  }
  if (newPath) {
    result.newPlasmidPath = newPath;
    result.addTo = newPath;
  }
  return result;
}

export interface InventoryDriftReport {
  /** Inventory items whose plasmidPath does not resolve to a known plasmid. */
  brokenPlasmidLinks: Array<{ itemId: string; itemPath: string; plasmidPath: string; matches?: string[] }>;
  /** kind=plasmid-stock items missing a plasmidPath. */
  orphanedPlasmidStocks: Array<{ itemId: string; itemPath: string }>;
  /** Plasmid notes whose `inventory-stocks` frontmatter references unknown ids or contradicts a stock forward link. */
  unmatchedFrontmatterStocks: Array<{ plasmidPath: string; missingStockId: string; forwardPlasmidPath?: string }>;
  /** A stable id still identifies the stock, but its old note link is dead. */
  movedStockLinks?: Array<{ itemId: string; itemPath: string; plasmidPath: string; oldPath: string }>;
  /** Known inventory items whose forward link is absent from the target backlink list. */
  missingReverseLinks?: Array<{ itemId: string; itemPath: string; plasmidPath: string }>;
}

// ────────────────────────────────────────────────────────────────────────────
// buildPlasmidStockLinks
// ────────────────────────────────────────────────────────────────────────────

/**
 * Group inventory items by their `plasmidPath` so a plasmid view can render
 * "stocks of this plasmid" without rescanning. Items with no `plasmidPath`
 * are skipped (they're not stocks of any plasmid). The result is sorted by
 * `plasmidPath` for stability; within each link the `stocks` array is sorted
 * by `id`. Plasmid-stock kinds with no plasmidPath surface as a per-link
 * warning so callers can flag drift inline.
 */
export function buildPlasmidStockLinks(
  items: ReadonlyArray<InventoryItem>,
): PlasmidStockLink[] {
  if (!Array.isArray(items)) return [];
  const byPath = new Map<string, PlasmidStockLink>();

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const plasmidPath = typeof item.plasmidPath === "string" ? item.plasmidPath.trim() : "";
    if (!plasmidPath) continue;
    const pathIdentity = normalizePlasmidPathIdentity(plasmidPath);
    let bucket = byPath.get(pathIdentity);
    if (!bucket) {
      bucket = { plasmidPath, stocks: [], warnings: [] };
      byPath.set(pathIdentity, bucket);
    }
    const id = typeof item.id === "string" ? item.id : "";
    const path = typeof item.path === "string" ? item.path : "";
    const status = typeof item.status === "string" ? item.status : undefined;
    const stockEntry: { id: string; path: string; status?: string } = { id, path };
    if (status !== undefined) stockEntry.status = status;
    (bucket.stocks as Array<{ id: string; path: string; status?: string }>).push(stockEntry);
    if (item.kind !== "plasmid-stock") {
      bucket.warnings.push(
        `Inventory item ${id || path || "(unknown)"} links to plasmid ${plasmidPath} but kind is ${item.kind}, not plasmid-stock`,
      );
    }
  }

  const out: PlasmidStockLink[] = [];
  for (const link of byPath.values()) {
    const sortedStocks = [...link.stocks].sort((a, b) => {
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return 0;
    });
    out.push({
      plasmidPath: link.plasmidPath,
      stocks: sortedStocks,
      warnings: [...link.warnings],
    });
  }
  out.sort((a, b) => (a.plasmidPath < b.plasmidPath ? -1 : a.plasmidPath > b.plasmidPath ? 1 : 0));
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// computeInventoryStocksFrontmatter
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute the canonical `inventory-stocks` frontmatter array for a single
 * plasmid note. Walks the inventory items, collects every item.id pointing
 * at this plasmidPath, dedupes, and sorts ascending so writes are stable.
 *
 * Trims whitespace on the path comparison so frontmatter that round-trips
 * through YAML stays well-formed. Empty / missing input → empty array.
 */
export function computeInventoryStocksFrontmatter(
  plasmidPath: string,
  items: ReadonlyArray<InventoryItem>,
): string[] {
  if (typeof plasmidPath !== "string" || !plasmidPath.trim()) return [];
  if (!Array.isArray(items) || items.length === 0) return [];
  const target = normalizePlasmidPathIdentity(plasmidPath);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const linked = normalizePlasmidPathIdentity(item.plasmidPath);
    if (linked !== target) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// validatePlasmidLink
// ────────────────────────────────────────────────────────────────────────────

/**
 * Validate a single inventory item's plasmidPath against the known set of
 * plasmid note paths. The function is permissive:
 *   - missing plasmidPath on a non-`plasmid-stock` kind → soft warning only
 *     (it's expected — most inventory items aren't stocks of a plasmid).
 *   - missing plasmidPath on `kind: plasmid-stock` → hard error.
 *   - plasmidPath that doesn't appear in `knownPlasmidPaths` → hard error.
 *   - empty `knownPlasmidPaths` → treats every plasmidPath as broken (the
 *     caller should pass an empty array deliberately to short-circuit).
 */
export function validatePlasmidLink(
  item: { plasmidPath?: string; kind: InventoryItemKind },
  knownPlasmidPaths: ReadonlyArray<string>,
): PlasmidLinkValidation {
  const c = item ?? ({} as { plasmidPath?: string; kind: InventoryItemKind });
  const kind = (c.kind ?? "other") as InventoryItemKind;
  const rawPath = typeof c.plasmidPath === "string" ? c.plasmidPath.trim() : "";

  if (!rawPath) {
    if (kind === "plasmid-stock") {
      return { ok: false, error: "plasmid-stock items must declare a plasmidPath" };
    }
    return {
      ok: true,
      warning: `kind ${kind} has no plasmidPath; nothing to validate`,
    };
  }

  const known = Array.isArray(knownPlasmidPaths) ? knownPlasmidPaths : [];
  const set = new Set<string>();
  for (const path of known) {
    const identity = normalizePlasmidPathIdentity(path);
    if (identity) set.add(identity);
  }
  if (!set.has(normalizePlasmidPathIdentity(rawPath))) {
    return { ok: false, error: `plasmidPath "${rawPath}" does not match any known plasmid note` };
  }
  return { ok: true };
}

// ────────────────────────────────────────────────────────────────────────────
// buildInventoryDriftReport
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a three-way drift report between inventory items and plasmid notes.
 *
 *   - `brokenPlasmidLinks` — inventory items whose plasmidPath does not
 *     match any plasmid note path supplied.
 *   - `orphanedPlasmidStocks` — kind=plasmid-stock items missing a
 *     plasmidPath altogether (these can't be linked yet).
 *   - `unmatchedFrontmatterStocks` — plasmid notes whose
 *     `inventory-stocks` frontmatter references inventory item ids that
 *     don't exist in the supplied items.
 *   - `missingReverseLinks` — inventory items whose valid forward pointer is
 *     absent from the target plasmid's backlink list.
 *
 * Empty inputs → empty report. All output arrays are sorted for stability
 * so downstream diffs / tests stay deterministic.
 */
/** A plasmid stock with no plasmid link: the health check lists each one, and the import preview counts them. */
export function isUnlinkedPlasmidStock(item: { kind?: unknown; plasmidPath?: unknown }): boolean {
  return item.kind === "plasmid-stock" && !(typeof item.plasmidPath === "string" && item.plasmidPath.trim());
}

export function buildInventoryDriftReport(
  items: ReadonlyArray<InventoryItem>,
  plasmidNotes: ReadonlyArray<{ path: string; frontmatter?: Record<string, unknown> | null }>,
  resolveLink?: (linkpath: string, sourcePath: string) => string | null,
): InventoryDriftReport {
  const safeItems: ReadonlyArray<InventoryItem> = Array.isArray(items) ? items : [];
  const safeNotes: ReadonlyArray<{ path: string; frontmatter?: Record<string, unknown> | null }> =
    Array.isArray(plasmidNotes) ? plasmidNotes : [];

  const knownPlasmidPaths = new Map<string, string>();
  const pathsByStem = new Map<string, string[]>();
  for (const note of safeNotes) {
    if (!note || typeof note !== "object") continue;
    if (typeof note.path === "string" && note.path.trim()) {
      const path = note.path.trim();
      knownPlasmidPaths.set(normalizePlasmidPathIdentity(path), path);
      const stem = path.split("/").pop()!.replace(/\.md$/i, "").toLocaleLowerCase();
      pathsByStem.set(stem, [...(pathsByStem.get(stem) ?? []), path]);
    }
  }

  const knownItemIds = new Set<string>();
  const itemById = new Map<string, InventoryItem>();
  const itemByPath = new Map<string, InventoryItem>();
  const itemsByStem = new Map<string, InventoryItem[]>();
  for (const item of safeItems) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.path === "string") {
      itemByPath.set(normalizePlasmidPathIdentity(item.path), item);
      const stem = item.path.split("/").pop()!.replace(/\.md$/i, "").toLocaleLowerCase();
      itemsByStem.set(stem, [...itemsByStem.get(stem) ?? [], item]);
    }
    if (typeof item.id === "string" && item.id.trim()) {
      knownItemIds.add(normalizeInventoryIdentity(item.id));
      itemById.set(normalizeInventoryIdentity(item.id), item);
    }
  }

  const brokenPlasmidLinks: Array<{ itemId: string; itemPath: string; plasmidPath: string; matches?: string[] }> = [];
  const orphanedPlasmidStocks: Array<{ itemId: string; itemPath: string }> = [];
  const resolvedPathByItem = new Map<InventoryItem, string>();

  const resolveItemPath = (link: string, sourcePath: string): string | null => {
    const linkpath = (link.match(/^\[\[([^\]]+)\]\]$/u)?.[1] ?? link).split("|")[0].split("#")[0].trim();
    const exact = knownPlasmidPaths.get(normalizePlasmidPathIdentity(linkpath))
      ?? knownPlasmidPaths.get(normalizePlasmidPathIdentity(`${linkpath}.md`));
    if (exact) return exact;
    const stem = linkpath.replace(/\.md$/i, "").toLocaleLowerCase();
    const matches = linkpath.includes("/") ? [] : pathsByStem.get(stem) ?? [];
    if (matches.length > 1) return null;
    const cached = resolveLink?.(linkpath, sourcePath);
    if (cached && knownPlasmidPaths.has(normalizePlasmidPathIdentity(cached))) return cached;
    return matches.length === 1 ? matches[0] : null;
  };

  for (const item of safeItems) {
    if (!item || typeof item !== "object") continue;
    const plasmidPath = typeof item.plasmidPath === "string" ? item.plasmidPath.trim() : "";
    const itemId = typeof item.id === "string" ? item.id : "";
    const itemPath = typeof item.path === "string" ? item.path : "";
    if (isUnlinkedPlasmidStock(item)) {
      orphanedPlasmidStocks.push({ itemId, itemPath });
      continue;
    }
    if (plasmidPath) {
      const resolved = resolveItemPath(plasmidPath, itemPath);
      if (resolved) resolvedPathByItem.set(item, resolved);
      else {
        const stem = plasmidPath.replace(/^\[\[|\]\]$/g, "").split("|")[0].replace(/\.md$/i, "").toLocaleLowerCase();
        const matches = !stem.includes("/") ? pathsByStem.get(stem) ?? [] : [];
        brokenPlasmidLinks.push({ itemId, itemPath, plasmidPath, ...(matches.length > 1 ? { matches: [...matches].sort() } : {}) });
      }
    }
  }

  const unmatchedFrontmatterStocks: InventoryDriftReport["unmatchedFrontmatterStocks"] = [];
  const missingReverseLinks: Array<{ itemId: string; itemPath: string; plasmidPath: string }> = [];
  const movedStockLinks: NonNullable<InventoryDriftReport["movedStockLinks"]> = [];
  const movedKeys = new Set<string>();
  const reverseIdsByPath = new Map<string, Set<string>>();
  for (const note of safeNotes) {
    if (!note || typeof note !== "object") continue;
    const path = typeof note.path === "string" ? note.path.trim() : "";
    if (!path) continue;
    const fm = note.frontmatter && typeof note.frontmatter === "object" && !Array.isArray(note.frontmatter)
      ? (note.frontmatter as Record<string, unknown>)
      : null;
    if (!fm) continue;
    const claimed = parseStockIds(fm["inventory-stocks"] ?? fm["inventoryStocks"] ?? fm["inventory_stocks"]);
    // Writers retain the stable id as the link alias when stock filenames move.
    // A dead note link must not be hidden by the still-valid id relationship.
    for (const raw of [fm["inventory-stock-notes"], fm["inventory-stocks"], fm["inventoryStocks"], fm["inventory_stocks"]]) {
      for (const entry of Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []) {
        if (typeof entry !== "string") continue;
        const wiki = entry.trim().match(/^\[\[([^|\]]+)(?:\|([^\]]+))?\]\]$/u);
        if (!wiki) continue;
        const oldPath = wiki[1].split("#")[0].trim();
        const owner = itemById.get(normalizeInventoryIdentity(wiki[2] ?? inventoryStockIdFromReference(entry)));
        if (!owner || !samePlasmidPathIdentity(resolvedPathByItem.get(owner), path)) continue;
        const direct = itemByPath.get(normalizePlasmidPathIdentity(oldPath)) ?? itemByPath.get(normalizePlasmidPathIdentity(`${oldPath}.md`));
        const stem = oldPath.replace(/\.md$/i, "").toLocaleLowerCase();
        const matches = oldPath.includes("/") ? [] : itemsByStem.get(stem) ?? [];
        const resolved = direct?.path ?? resolveLink?.(oldPath, path) ?? (matches.length === 1 ? matches[0].path : undefined);
        if (samePlasmidPathIdentity(resolved, owner.path)) continue;
        const key = `${normalizePlasmidPathIdentity(path)}\u0000${normalizeInventoryIdentity(owner.id)}`;
        if (!movedKeys.has(key)) {
          movedKeys.add(key);
          movedStockLinks.push({ itemId: owner.id, itemPath: owner.path, plasmidPath: path, oldPath });
        }
      }
    }
    reverseIdsByPath.set(
      normalizePlasmidPathIdentity(path),
      new Set(claimed.map((id) => normalizeInventoryIdentity(id))),
    );
    for (const id of claimed) {
      const owner = itemById.get(normalizeInventoryIdentity(id));
      const forwardPath = owner ? resolvedPathByItem.get(owner) ?? owner.plasmidPath : undefined;
      const contradicts = forwardPath && !samePlasmidPathIdentity(forwardPath, path);
      if (!knownItemIds.has(normalizeInventoryIdentity(id)) || contradicts) {
        unmatchedFrontmatterStocks.push({ plasmidPath: path, missingStockId: id, ...(contradicts ? { forwardPlasmidPath: forwardPath } : {}) });
      }
    }
  }

  for (const item of safeItems) {
    if (!item || typeof item !== "object") continue;
    const plasmidPath = typeof item.plasmidPath === "string" ? item.plasmidPath.trim() : "";
    const itemId = typeof item.id === "string" ? item.id.trim() : "";
    const itemPath = typeof item.path === "string" ? item.path : "";
    const pathIdentity = normalizePlasmidPathIdentity(resolvedPathByItem.get(item) ?? "");
    if (!pathIdentity || !itemId || !knownPlasmidPaths.has(pathIdentity)) continue;
    const reverseIds = reverseIdsByPath.get(pathIdentity) ?? new Set<string>();
    if (!reverseIds.has(normalizeInventoryIdentity(itemId))) {
      missingReverseLinks.push({
        itemId,
        itemPath,
        plasmidPath: knownPlasmidPaths.get(pathIdentity) ?? plasmidPath,
      });
    }
  }

  // Sort each array for deterministic output.
  brokenPlasmidLinks.sort((a, b) => {
    if (a.itemId !== b.itemId) return a.itemId < b.itemId ? -1 : 1;
    if (a.itemPath !== b.itemPath) return a.itemPath < b.itemPath ? -1 : 1;
    return a.plasmidPath < b.plasmidPath ? -1 : a.plasmidPath > b.plasmidPath ? 1 : 0;
  });
  orphanedPlasmidStocks.sort((a, b) => {
    if (a.itemId !== b.itemId) return a.itemId < b.itemId ? -1 : 1;
    return a.itemPath < b.itemPath ? -1 : a.itemPath > b.itemPath ? 1 : 0;
  });
  unmatchedFrontmatterStocks.sort((a, b) => {
    if (a.plasmidPath !== b.plasmidPath) return a.plasmidPath < b.plasmidPath ? -1 : 1;
    return a.missingStockId < b.missingStockId ? -1 : a.missingStockId > b.missingStockId ? 1 : 0;
  });
  missingReverseLinks.sort((a, b) => {
    if (a.itemId !== b.itemId) return a.itemId < b.itemId ? -1 : 1;
    if (a.itemPath !== b.itemPath) return a.itemPath < b.itemPath ? -1 : 1;
    return a.plasmidPath < b.plasmidPath ? -1 : a.plasmidPath > b.plasmidPath ? 1 : 0;
  });

  return { brokenPlasmidLinks, orphanedPlasmidStocks, unmatchedFrontmatterStocks, missingReverseLinks, ...(movedStockLinks.length ? { movedStockLinks } : {}) };
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

function parseStockIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const value of raw) {
      if (typeof value === "string") {
        const id = inventoryStockIdFromReference(value);
        if (id) out.push(id);
      } else if (typeof value === "number" && Number.isFinite(value)) {
        out.push(String(value));
      }
    }
    return out;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (/^\[\[[\s\S]*?\]\]$/.test(trimmed)) {
      const id = inventoryStockIdFromReference(trimmed);
      return id ? [id] : [];
    }
    return trimmed
      .split(/[,\s]+/)
      .map((part) => inventoryStockIdFromReference(part))
      .filter(Boolean);
  }
  return [];
}
