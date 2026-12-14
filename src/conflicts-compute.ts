/**
 * conflicts-compute.ts — Pure vault-wide conflict scan.
 *
 * Extracted from `operations.ts` `find_conflicts` execute body so the
 * computation can be cached by `ConflictsIndex` and reused by
 * `context_pack` without dispatching the operation through the registry.
 *
 * The scan detects:
 *   (a) `molbio-parent-notes` references that don't resolve
 *   (b) `inventory-stocks` references missing an inventory note
 *   (c) primer notes whose sequence doesn't bind on the linked plasmid
 *       (checks both strands)
 *   (d) feature start/end outside `[1, length]` on plasmid notes
 *       (surfaces stale features after sequence edits)
 *   (e) duplicate inventory barcodes (same barcode value on
 *       two or more inventory items)
 *   (f) duplicate plasmid basenames (two markdown files in
 *       different folders sharing the same basename)
 *   (g) duplicate primer names in the Primers.md library
 *       (write-time guards prevent new duplicates but historical entries
 *       from older vaults can still collide)
 *   (h) duplicate feature names within a single plasmid
 *       (same name on two features with different start/end coords)
 *
 * Public surface is intentionally narrow: one function + the result type
 * + the summarize helper. The operation in `operations.ts` becomes a thin
 * wrapper that routes through `conflictsIndex.getOrInit(app)`.
 *
 * The optional `VaultFactsPerFileCache` parameter, when provided, routes
 * every per-file frontmatter + body read through the cache. On a 5k-note
 * vault the cold first call still walks the full vault, but a follow-up
 * rebuild after a single-file invalidate hits the cache for every
 * non-evicted path. This mirrors the per-file cache in `MolBioGraphIndex` and
 * the lineage walker memo. The cache is shared with
 * `MolBioGraphIndex.getPerFileCache()` — see `conflicts-index.ts` for wiring.
 */
import type { App, TFile } from "obsidian";
import type { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";
import { findPrimerLibraryFile } from "./primer-library-file";
import { parsePrimerLibrary } from "./plasmid/primer-library";
import { extractPlasmidBlockBody } from "./plasmid/feature-yaml";
import { classifyNotebookKind } from "./notebook-classify";
import { diagnoseFrontmatterDrift } from "./molbio-relation-keys";

export interface FindConflictsResult {
  missingParents: Array<{ note: string; missingParent: string }>;
  brokenInventoryLinks: Array<{ plasmid: string; missingStockId: string }>;
  unbindingPrimers: Array<{ primer: string; targetPlasmid: string; reason: string }>;
  featureOutOfBounds: Array<{
    plasmid: string;
    feature: string;
    start: number;
    end: number;
    length: number;
    reason: string;
  }>;
  /**
   * Duplicate barcodes across inventory items. Each group has
   * the same barcode value on 2+ inventory notes. `paths` are vault-relative.
   * Strings (not TFile) keep the result JSON-serializable for the HTTP/MCP
   * boundary and the operation-registry cache.
   */
  duplicateBarcodes: Array<{ barcode: string; paths: string[] }>;
  /**
   * Duplicate plasmid basenames (e.g., two `pUC19.md` files in
   * different folders). The HTTP bridge's plasmid resolver raises
   * `AMBIGUOUS_PLASMID` for these at request time; surfacing them in the
   * dashboard lets a vault owner triage proactively.
   */
  duplicatePlasmidBasenames: Array<{ basename: string; paths: string[] }>;
  /**
   * Duplicate primer names in the `Primers.md` library doc.
   * Write-time guards prevent new duplicates, but historical
   * vaults can still hold dupes from older saves. `sources` are 1-based
   * entry indices in the library doc so a user can locate them in the table.
   */
  duplicatePrimerNames: Array<{ name: string; sources: string[] }>;
  /**
   * Duplicate feature names within a single plasmid note's
   * ```plasmid``` block. The auto-suffix write guard prevents new collisions
   * but stale features from older notes can still surface here. `features`
   * lists every coord pair sharing the name so the user can see at a glance
   * whether the duplicate is benign (same coords) or divergent.
   */
  duplicateFeatureNames: Array<{
    plasmidPath: string;
    name: string;
    features: Array<{ start: number; end: number }>;
  }>;
  summary: { total: number };
}

function reverseComplementSimple(seq: string): string {
  const map: Record<string, string> = {
    A: "T", T: "A", C: "G", G: "C", N: "N",
    a: "t", t: "a", c: "g", g: "c", n: "n",
  };
  let out = "";
  for (let i = seq.length - 1; i >= 0; i--) {
    out += map[seq[i]] ?? "N";
  }
  return out;
}

/**
 * route a frontmatter read through the per-file cache when one is
 * provided, falling back to the direct metadataCache lookup. The cache
 * snapshot is taken from Obsidian's metadataCache at extract time, so this
 * preserves identical semantics — same field values, same null-when-missing
 * behavior — just with caching layered on. The (cache, includeContent: false)
 * pattern matches how the notebook-graph collector consumes frontmatter.
 */
async function getFrontmatter(
  app: App,
  file: { path: string },
  cache: VaultFactsPerFileCache | undefined,
): Promise<Record<string, unknown> | null> {
  if (cache) {
    const entry = await cache.getOrExtract(app, file as any, { includeContent: false });
    return entry.frontmatter;
  }
  return (app.metadataCache.getFileCache(file as any)?.frontmatter ?? null) as
    | Record<string, unknown>
    | null;
}

/**
 * route a body read through the per-file cache when one is provided.
 * On cache hit (or partial upgrade), returns the cached content directly.
 * On miss or no cache, falls through to `app.vault.cachedRead`. The empty
 * string fallback matches the prior behavior where unreadable files were
 * skipped silently by the surrounding try/catch.
 */
async function getContent(
  app: App,
  file: { path: string },
  cache: VaultFactsPerFileCache | undefined,
): Promise<string> {
  if (cache) {
    const entry = await cache.getOrExtract(app, file as any, { includeContent: true });
    return entry.content ?? "";
  }
  return app.vault.cachedRead(file as any);
}

interface ConflictScope {
  files: TFile[];
  pathsByBasename: Map<string, string>;
  allPaths: Set<string>;
  inventoryIds: Set<string>;
  plasmidByKey: Map<string, { path: string; sequence: string | null }>;
  primerLibrary: boolean;
  /** Yield to the event loop every N notes per pass; a full scan yields every 100. */
  yieldEvery?: number;
}

export async function computeConflicts(
  app: App,
  cache?: VaultFactsPerFileCache,
  scope?: ConflictScope,
): Promise<FindConflictsResult> {
  const files = scope?.files ?? app.vault.getMarkdownFiles();
  const pathsByBasename = scope?.pathsByBasename ?? new Map<string, string>();
  const allPaths = scope?.allPaths ?? new Set<string>();
  for (const f of scope ? [] : files) {
    pathsByBasename.set(f.basename, f.path);
    allPaths.add(f.path);
  }
  // Only notes flagged as inventory items are valid stock-id aliases.
  // Otherwise every note in the vault would alias its basename + id into the
  // inventory pool, and a broken inventory-stocks link to "MyStock-001"
  // would silently resolve against an unrelated note named MyStock-001.md.
  const inventoryIds = scope?.inventoryIds ?? new Set<string>();
  const yieldEvery = scope ? scope.yieldEvery ?? 0 : 100;
  let scanned = 0;
  for (const f of scope ? [] : files) {
    if (yieldEvery && ++scanned % yieldEvery === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const fm = await getFrontmatter(app, f, cache);
    if (!fm) continue;
    const kind = (fm as any)["molbio-kind"];
    const isInventory = kind === "inventory"
      || kind === "plasmid-stock"
      || kind === "strain"
      || kind === "oligo"
      || (fm as any).kind === "inventory";
    if (!isInventory) continue;
    const id = (fm as any).id ?? (fm as any)["molbio-id"];
    if (typeof id === "string" && id.trim()) inventoryIds.add(id.trim());
    inventoryIds.add(f.basename);
  }

  const missingParents: FindConflictsResult["missingParents"] = [];
  const brokenInventoryLinks: FindConflictsResult["brokenInventoryLinks"] = [];
  const unbindingPrimers: FindConflictsResult["unbindingPrimers"] = [];
  const featureOutOfBounds: FindConflictsResult["featureOutOfBounds"] = [];
  const duplicateBarcodes: FindConflictsResult["duplicateBarcodes"] = [];
  const duplicatePlasmidBasenames: FindConflictsResult["duplicatePlasmidBasenames"] = [];
  const duplicatePrimerNames: FindConflictsResult["duplicatePrimerNames"] = [];
  const duplicateFeatureNames: FindConflictsResult["duplicateFeatureNames"] = [];

  // buckets populated during the per-file frontmatter walk
  // below so we don't re-iterate the vault. The barcode bucket dedupes
  // case-sensitively (barcodes are typically alphanumeric IDs) and
  // accumulates the source paths per barcode. Basename candidates are
  // classified below before they can become plasmid conflicts.
  const barcodeBucket = new Map<string, string[]>();
  const basenameBucket = new Map<string, typeof files>();
  for (const f of files) {
    const existing = basenameBucket.get(f.basename);
    if (existing) existing.push(f);
    else basenameBucket.set(f.basename, [f]);
  }

  type PlasmidIdx = { path: string; sequence: string | null };
  const plasmidByKey = scope?.plasmidByKey ?? new Map<string, PlasmidIdx>();

  scanned = 0;
  for (const f of files) {
    if (yieldEvery && ++scanned % yieldEvery === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const fm = await getFrontmatter(app, f, cache);
    if (!fm) continue;
    const parents = (fm as any)["molbio-parent-notes"];
    if (Array.isArray(parents)) {
      for (const p of parents) {
        if (typeof p !== "string") continue;
        const cleaned = p.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
        const stripped = cleaned.replace(/\.md$/i, "");
        const directHit = allPaths.has(cleaned) || allPaths.has(`${stripped}.md`);
        const basenameHit = pathsByBasename.has(stripped);
        if (!directHit && !basenameHit) {
          missingParents.push({ note: f.path, missingParent: cleaned });
        }
      }
    }
    const stocks = (fm as any)["inventory-stocks"]
      ?? (fm as any).inventoryStocks
      ?? (fm as any).inventory_stocks;
    if (Array.isArray(stocks)) {
      for (const s of stocks) {
        if (typeof s !== "string") continue;
        const cleaned = s.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
        const stripped = cleaned.replace(/\.md$/i, "");
        const directHit = allPaths.has(cleaned) || allPaths.has(`${stripped}.md`);
        const basenameHit = pathsByBasename.has(stripped);
        // match both `.md`-suffixed and bare forms so a
        // suffixed inventory-stocks link still resolves.
        if (
          !directHit
          && !basenameHit
          && !inventoryIds.has(cleaned)
          && !inventoryIds.has(stripped)
        ) {
          brokenInventoryLinks.push({ plasmid: f.path, missingStockId: cleaned });
        }
      }
    }
    const fmKind = (fm as any)["molbio-kind"];
    if (!scope && fmKind === "plasmid") {
      const id = typeof (fm as any)["molbio-id"] === "string"
        ? ((fm as any)["molbio-id"] as string).trim()
        : null;
      const idx: PlasmidIdx = { path: f.path, sequence: null };
      plasmidByKey.set(f.basename.toLowerCase(), idx);
      if (id) plasmidByKey.set(id.toLowerCase(), idx);
    }

    // barcode collection. Mirrors the inventory bootstrap's
    // kind filter (`inventory`, `plasmid-stock`, `strain`, `oligo`, plus the
    // legacy `kind: inventory` shape) so we only count barcodes on notes
    // that the inventory index treats as real items. Aliases (`qr`,
    // `qrCode`, `qr_code`) match `notebook-inventory.parseStringField`'s
    // barcode field list.
    const isInventoryItem = fmKind === "inventory"
      || fmKind === "plasmid-stock"
      || fmKind === "strain"
      || fmKind === "oligo"
      || (fm as any).kind === "inventory";
    if (isInventoryItem) {
      const barcodeRaw =
        (fm as any).barcode
        ?? (fm as any).qr
        ?? (fm as any).qrCode
        ?? (fm as any).qr_code;
      if (typeof barcodeRaw === "string") {
        const barcode = barcodeRaw.trim();
        if (barcode) {
          const existing = barcodeBucket.get(barcode);
          if (existing) existing.push(f.path);
          else barcodeBucket.set(barcode, [f.path]);
        }
      }
    }
  }

  // Only plasmid notes can make plasmid name resolution ambiguous. Read
  // bodies only for colliding names whose frontmatter does not classify them.
  for (const [basename, candidates] of basenameBucket) {
    if (candidates.length < 2) continue;
    const paths: string[] = [];
    for (const file of candidates) {
      const fm = await getFrontmatter(app, file, cache);
      let kind = classifyNotebookKind({ frontmatter: fm, path: file.path });
      if (kind === "other") {
        try {
          kind = classifyNotebookKind({ frontmatter: fm, path: file.path, content: await getContent(app, file, cache) });
        } catch { /* An unreadable note cannot establish a plasmid collision. */ }
      }
      if (kind === "plasmid") paths.push(file.path);
    }
    if (paths.length > 1) {
      duplicatePlasmidBasenames.push({ basename, paths: paths.sort() });
    }
  }
  duplicatePlasmidBasenames.sort((a, b) => a.basename.localeCompare(b.basename));

  // surface barcode collisions.
  for (const [barcode, paths] of barcodeBucket) {
    if (paths.length > 1) {
      duplicateBarcodes.push({ barcode, paths: [...paths].sort() });
    }
  }
  duplicateBarcodes.sort((a, b) => a.barcode.localeCompare(b.barcode));

  scanned = 0;
  for (const f of files) {
    if (yieldEvery && ++scanned % yieldEvery === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const fm = await getFrontmatter(app, f, cache);
    if (!fm) continue;
    if ((fm as any)["molbio-kind"] !== "primer") continue;
    const seqRaw = (fm as any).sequence;
    if (typeof seqRaw !== "string") continue;
    const primerSeq = seqRaw.trim().toUpperCase().replace(/[^ACGTN]/g, "");
    if (primerSeq.length < 8) continue;

    const targetRaw =
      (fm as any).target
      ?? (fm as any)["linked-plasmid"]
      ?? (fm as any)["plasmid-path"]
      ?? (fm as any).plasmid;
    if (typeof targetRaw !== "string" || !targetRaw.trim()) continue;
    const targetClean = targetRaw.trim()
      .replace(/^\[\[/, "").replace(/\]\]$/, "")
      .split("|")[0].trim().replace(/\.md$/i, "");
    const idx = plasmidByKey.get(targetClean.toLowerCase());
    if (!idx) {
      unbindingPrimers.push({
        primer: f.path,
        targetPlasmid: targetClean,
        reason: "target plasmid not found in vault",
      });
      continue;
    }

    if (idx.sequence === null) {
      try {
        const pFile = app.vault.getAbstractFileByPath(idx.path);
        if (!(pFile && "extension" in pFile)) {
          idx.sequence = "";
        } else {
          const content = await getContent(app, pFile as any, cache);
          let block = "";
          try { block = extractPlasmidBlockBody(content); } catch { /* not a plasmid note */ }
          const seqMatch = block.match(/sequence:\s*\|\s*\n([\s\S]*?)(?:\n\w[\w-]*:|$)/);
          const seqRaw2 = seqMatch?.[1] ?? "";
          idx.sequence = seqRaw2
            .split(/\n+/)
            .map((line) => line.trim().toUpperCase().replace(/[^ACGTN]/g, ""))
            .join("");
        }
      } catch {
        idx.sequence = "";
      }
    }
    const plasmidSeq = idx.sequence ?? "";
    if (!plasmidSeq) {
      unbindingPrimers.push({
        primer: f.path,
        targetPlasmid: targetClean,
        reason: "target plasmid has no readable sequence",
      });
      continue;
    }

    const haystack = plasmidSeq + plasmidSeq.slice(0, Math.max(0, primerSeq.length - 1));
    const rcPrimer = reverseComplementSimple(primerSeq);
    if (!haystack.includes(primerSeq) && !haystack.includes(rcPrimer)) {
      unbindingPrimers.push({
        primer: f.path,
        targetPlasmid: targetClean,
        reason: "primer sequence does not bind on either strand",
      });
    }
  }

  scanned = 0;
  for (const f of files) {
    if (yieldEvery && ++scanned % yieldEvery === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const fm = await getFrontmatter(app, f, cache);
    if (!fm) continue;
    if ((fm as any)["molbio-kind"] !== "plasmid") continue;
    try {
      const content = await getContent(app, f, cache);
      let block = "";
      try { block = extractPlasmidBlockBody(content); } catch { /* not a plasmid note */ }
      if (!block) continue;
      const lengthMatch = block.match(/^length:\s*(\d+)/m);
      const declaredLength = lengthMatch ? Number(lengthMatch[1]) : 0;
      const hasFeatures = /^features:\s*\n/m.test(block);
      if (!hasFeatures) continue;
      const entries = block.split(/^\s*-\s+name:\s+/m).slice(1);
      // per-plasmid feature-name bucket. Collected during the
      // same parse pass so duplicateFeatureNames doesn't need a second walk.
      // Two features with the same name + IDENTICAL coords are tolerated
      // (e.g. annotation re-imports) — only a divergent coord pair counts.
      const featureNameBucket = new Map<string, Array<{ start: number; end: number }>>();
      for (const entry of entries) {
        const nameMatch = entry.match(/^([^\n]+?)\s*$/m);
        const startMatch = entry.match(/^\s+start:\s*(\d+)/m);
        const endMatch = entry.match(/^\s+end:\s*(\d+)/m);
        if (!startMatch || !endMatch) continue;
        const start = Number(startMatch[1]);
        const end = Number(endMatch[1]);
        const name = nameMatch?.[1]?.replace(/^["'](.*)["']$/, "$1") ?? "(unnamed)";
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

        // Feed the feature-name bucket regardless of bounds — a duplicate
        // name with stale coords still counts as a duplicate-name conflict.
        const nameKey = name.trim();
        if (nameKey) {
          const list = featureNameBucket.get(nameKey);
          if (list) list.push({ start, end });
          else featureNameBucket.set(nameKey, [{ start, end }]);
        }

        if (!declaredLength || !Number.isFinite(declaredLength) || declaredLength <= 0) continue;
        if (start < 1 || start > declaredLength) {
          featureOutOfBounds.push({
            plasmid: f.path,
            feature: name,
            start,
            end,
            length: declaredLength,
            reason: `start ${start} outside [1, ${declaredLength}]`,
          });
          continue;
        }
        if (end < 1 || end > declaredLength) {
          featureOutOfBounds.push({
            plasmid: f.path,
            feature: name,
            start,
            end,
            length: declaredLength,
            reason: `end ${end} outside [1, ${declaredLength}]`,
          });
        }
      }
      // surface duplicate feature names within this plasmid.
      // A group counts only when at least two coord pairs DIFFER (otherwise
      // they're identical-coord noise from re-annotation runs). We list
      // every coord pair in the group so the dashboard row shows the user
      // exactly what diverged.
      for (const [name, occurrences] of featureNameBucket) {
        if (occurrences.length < 2) continue;
        const first = occurrences[0];
        const allSame = occurrences.every(
          (o) => o.start === first.start && o.end === first.end,
        );
        if (allSame) continue;
        duplicateFeatureNames.push({
          plasmidPath: f.path,
          name,
          features: occurrences,
        });
      }
    } catch {
      /* Skip notes we can't read */
    }
  }
  duplicateFeatureNames.sort((a, b) => {
    const byPath = a.plasmidPath.localeCompare(b.plasmidPath);
    return byPath !== 0 ? byPath : a.name.localeCompare(b.name);
  });

  // Duplicate primer names from the `Primers.md` library doc.
  // Uses the existing `parsePrimerLibrary` so the scan stays decoupled from
  // the YAML format. Comparison is case-insensitive and trims surrounding
  // whitespace to match the write-time guard in `validatePrimer`. Sources
  // are rendered as "Primers.md #<1-based-entry-index>" so users can locate
  // the rows in the library table.
  if (!scope || scope.primerLibrary) try {
    const primersFile = findPrimerLibraryFile(app);
    if (primersFile && "extension" in primersFile) {
      const content = await getContent(app, primersFile as any, cache);
      const doc = parsePrimerLibrary(content);
      const primerNameBucket = new Map<string, string[]>();
      doc.primers.forEach((primer, idx) => {
        const key = primer.name.trim().toLowerCase();
        if (!key) return;
        const source = `Primers.md #${idx + 1} (${primer.name.trim()})`;
        const existing = primerNameBucket.get(key);
        if (existing) existing.push(source);
        else primerNameBucket.set(key, [source]);
      });
      for (const [name, sources] of primerNameBucket) {
        if (sources.length > 1) {
          duplicatePrimerNames.push({ name, sources });
        }
      }
      duplicatePrimerNames.sort((a, b) => a.name.localeCompare(b.name));
    }
  } catch {
    /* Primers.md unreadable — leave the facet empty rather than blowing up the whole scan. */
  }

  return {
    missingParents,
    brokenInventoryLinks,
    unbindingPrimers,
    featureOutOfBounds,
    duplicateBarcodes,
    duplicatePlasmidBasenames,
    duplicatePrimerNames,
    duplicateFeatureNames,
    summary: {
      total:
        missingParents.length
        + brokenInventoryLinks.length
        + unbindingPrimers.length
        + featureOutOfBounds.length
        + duplicateBarcodes.length
        + duplicatePlasmidBasenames.length
        + duplicatePrimerNames.length
        + duplicateFeatureNames.length,
    },
  };
}

export function summarizeConflicts(r: FindConflictsResult): string {
  return (
    `find_conflicts: ${r.missingParents.length} missing parents, `
    + `${r.brokenInventoryLinks.length} broken inventory, `
    + `${r.unbindingPrimers.length} non-binding primers, `
    + `${r.featureOutOfBounds.length} out-of-bounds features, `
    + `${r.duplicateBarcodes.length} duplicate barcodes, `
    + `${r.duplicatePlasmidBasenames.length} duplicate plasmid basenames, `
    + `${r.duplicatePrimerNames.length} duplicate primer names, `
    + `${r.duplicateFeatureNames.length} duplicate feature names`
  );
}

export interface ConflictDriftEntry {
  notePath: string;
  noteBasename: string;
  driftCount: number;
  driftSummary: string;
}

type PathBuckets = Map<string, Set<string>>;
type BucketKey = [PathBuckets, string];

/** Result lists whose rows each belong to one note. */
const PER_PATH_KEYS = ["missingParents", "brokenInventoryLinks", "unbindingPrimers", "featureOutOfBounds", "duplicateFeatureNames"] as const;
type PerPathKey = typeof PER_PATH_KEYS[number];

type ConflictFile = {
  /** Path snapshot: Obsidian mutates TFile.path in place on rename. */
  file: TFile;
  /** Held by reference, not cloned. An update removes the keys below, which
   *  were taken when the note was read, so an in-place edit cannot strand
   *  the old ones. */
  frontmatter: Record<string, unknown> | null;
  keys: BucketKey[];
  order: number;
  /** Computed on first `getDrift()`; null when the note has none. */
  drift?: ConflictDriftEntry | null;
};

function linkKey(value: string): string {
  return value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
}

function bucketAdd(buckets: PathBuckets, key: string, path: string): void {
  if (!key) return;
  let paths = buckets.get(key);
  if (!paths) buckets.set(key, paths = new Set());
  paths.add(path);
}

function pushLinkKeys(keys: BucketKey[], buckets: PathBuckets, values: unknown): void {
  if (!Array.isArray(values)) return;
  for (const value of values) {
    if (typeof value !== "string") continue;
    const clean = linkKey(value);
    const stripped = clean.replace(/\.md$/i, "");
    keys.push([buckets, clean]);
    if (stripped !== clean) keys.push([buckets, stripped]);
  }
}

function rowPath(entry: object): string {
  const row = entry as Record<string, string>;
  return "note" in row ? row.note : "plasmid" in row ? row.plasmid : "primer" in row ? row.primer : row.plasmidPath;
}

function driftEntry(record: ConflictFile): ConflictDriftEntry | null {
  const frontmatter = record.frontmatter;
  const drift = frontmatter ? diagnoseFrontmatterDrift(frontmatter) : [];
  if (!drift.length) return null;
  const display = (value: unknown): string => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text && text.length > 80 ? `${text.slice(0, 77)}…` : (text ?? "—");
  };
  const seen = new Set<string>();
  const pieces: string[] = [];
  for (const entry of drift) {
    if (seen.has(entry.canonicalKey)) continue;
    seen.add(entry.canonicalKey);
    pieces.push(`${entry.canonicalKey} wins (${display(frontmatter![entry.canonicalKey])}); ${entry.legacyKey} has ${display(entry.value)}`);
  }
  return { notePath: record.file.path, noteBasename: record.file.basename, driftCount: drift.length, driftSummary: pieces.join(", ") };
}

/**
 * Per-path facts and reverse dependencies; the full scanner remains the
 * reference result. The first update is a cold build: it reads each note's
 * frontmatter once, fills only the lookups the scanner needs, and scans
 * every note once, so it costs no more than a full scan. The reverse maps
 * and per-path rows are built from those records on the first vault event.
 * Later updates re-read only the changed paths and rescan the notes whose
 * result they can change.
 */
export class IncrementalConflicts {
  private records = new Map<string, ConflictFile>();
  /** Result rows by owning path, only for paths that have any. */
  private contributions = new Map<string, Array<[PerPathKey, unknown]>>();
  private basenames: PathBuckets = new Map();
  private stocks: PathBuckets = new Map();
  private barcodes: PathBuckets = new Map();
  private plasmids: PathBuckets = new Map();
  private parentsToPaths: PathBuckets = new Map();
  private stocksToPaths: PathBuckets = new Map();
  private primersToPaths: PathBuckets = new Map();
  private pathsByBasename = new Map<string, string>();
  private allPaths = new Set<string>();
  private inventoryIds = new Set<string>();
  private plasmidByKey = new Map<string, { path: string; sequence: string | null }>();
  private duplicateBarcodes = new Map<string, FindConflictsResult["duplicateBarcodes"][number]>();
  private duplicateBasenames = new Map<string, FindConflictsResult["duplicatePlasmidBasenames"][number]>();
  private duplicatePrimerNames: FindConflictsResult["duplicatePrimerNames"] = [];
  private driftList: ConflictDriftEntry[] | null = null;
  /** The cold build's result until the first update indexes it by path. */
  private coldResult: FindConflictsResult | null = null;
  private nextOrder = 0;
  private initialized = false;
  private primerLibraryPath: string | null = null;
  lastUpdatedPaths = 0;
  lastEvaluatedPaths = 0;

  private keysFor(file: TFile, fm: Record<string, unknown> | null): BucketKey[] {
    const keys: BucketKey[] = [[this.basenames, file.basename]];
    if (!fm) return keys;
    const kind = fm["molbio-kind"];
    if (kind === "inventory" || kind === "plasmid-stock" || kind === "strain" || kind === "oligo" || fm.kind === "inventory") {
      const id = fm.id ?? fm["molbio-id"];
      keys.push([this.stocks, file.basename]);
      if (typeof id === "string") keys.push([this.stocks, id.trim()]);
      const barcode = fm.barcode ?? fm.qr ?? fm.qrCode ?? fm.qr_code;
      if (typeof barcode === "string") keys.push([this.barcodes, barcode.trim()]);
    }
    if (kind === "plasmid") {
      keys.push([this.plasmids, file.basename.toLowerCase()]);
      if (typeof fm["molbio-id"] === "string") keys.push([this.plasmids, fm["molbio-id"].trim().toLowerCase()]);
    }
    pushLinkKeys(keys, this.parentsToPaths, fm["molbio-parent-notes"]);
    pushLinkKeys(keys, this.stocksToPaths, fm["inventory-stocks"] ?? fm.inventoryStocks ?? fm.inventory_stocks);
    const target = fm.target ?? fm["linked-plasmid"] ?? fm["plasmid-path"] ?? fm.plasmid;
    if (kind === "primer" && typeof target === "string") {
      keys.push([this.primersToPaths, linkKey(target).replace(/\.md$/i, "").toLowerCase()]);
    }
    return keys;
  }

  private affect(record: ConflictFile, affected: Set<string>): void {
    const add = (paths?: Set<string>): void => { paths?.forEach((path) => affected.add(path)); };
    for (const key of [record.file.path, record.file.path.replace(/\.md$/i, ""), record.file.basename]) {
      add(this.parentsToPaths.get(key));
      add(this.stocksToPaths.get(key));
    }
    for (const [buckets, key] of record.keys) {
      if (buckets === this.stocks) add(this.stocksToPaths.get(key));
      if (buckets === this.plasmids) add(this.primersToPaths.get(key));
      if (buckets === this.barcodes || buckets === this.basenames) add(buckets.get(key));
    }
  }

  private updateKeys(record: ConflictFile, remove: boolean): void {
    for (const [buckets, key] of record.keys) {
      if (!key) continue;
      if (remove) {
        const paths = buckets.get(key);
        paths?.delete(record.file.path);
        if (paths?.size === 0) buckets.delete(key);
      } else bucketAdd(buckets, key, record.file.path);
      const paths = buckets.get(key);
      if (buckets === this.basenames) {
        if (paths?.size) this.pathsByBasename.set(key, paths.values().next().value!);
        else this.pathsByBasename.delete(key);
      }
      if (buckets === this.stocks) {
        if (paths?.size) this.inventoryIds.add(key);
        else this.inventoryIds.delete(key);
      }
      if (buckets === this.plasmids) {
        // The full scanner resolves duplicate aliases to the last vault entry.
        const last = paths && [...paths].sort((a, b) => this.records.get(a)!.order - this.records.get(b)!.order).pop();
        if (last) this.plasmidByKey.set(key, { path: last, sequence: null });
        else this.plasmidByKey.delete(key);
      }
    }
  }

  private recordFor(file: TFile, frontmatter: Record<string, unknown> | null, order: number): ConflictFile {
    const identity = { path: file.path, basename: file.basename, extension: file.extension } as TFile;
    return { file: identity, frontmatter, keys: this.keysFor(identity, frontmatter), order };
  }

  /** The scanner's view of the vault: stored frontmatter, and each body read once per update. */
  private scopedApp(app: App, cache: VaultFactsPerFileCache | undefined): App {
    const contents = new Map<string, Promise<string>>();
    return {
      vault: {
        getAbstractFileByPath: (path: string) => app.vault.getAbstractFileByPath(path),
        // Only the library lookup needs enumeration in a scoped scan. Use
        // indexed candidates so a delta never enumerates the live vault.
        getMarkdownFiles: () => this.primerLibraryFiles(),
        cachedRead: (file: TFile) => {
          let content = contents.get(file.path);
          if (!content) {
            const live = this.records.has(file.path) ? app.vault.getAbstractFileByPath(file.path) as TFile : file;
            contents.set(file.path, content = getContent(app, live, cache));
          }
          return content;
        },
      },
      metadataCache: {
        // A record carries `frontmatter`, which is all the scanner reads.
        getFileCache: (file: TFile) => this.records.get(file.path) ?? null,
        getFirstLinkpathDest: (link: string, source: string) => app.metadataCache.getFirstLinkpathDest(link, source),
      },
    } as unknown as App;
  }

  private primerLibraryFiles(): TFile[] {
    const records = this.initialized
      ? [...(this.basenames.get("Primers") ?? [])].map((path) => this.records.get(path)!)
      : [...this.records.values()].filter((record) => record.file.basename === "Primers");
    return records.sort((a, b) => a.order - b.order).map((record) => record.file);
  }

  private primerLibraryAt(app: App): string | null {
    try {
      const library = findPrimerLibraryFile(this.scopedApp(app, undefined));
      return library && "extension" in library ? library.path : null;
    } catch {
      return null; // Match the full scanner's unreadable-library fallback.
    }
  }

  private recordContributions(partial: FindConflictsResult, scopeFiles: readonly TFile[]): void {
    for (const file of scopeFiles) this.contributions.delete(file.path);
    for (const key of PER_PATH_KEYS) {
      for (const entry of partial[key]) {
        const path = rowPath(entry);
        let rows = this.contributions.get(path);
        if (!rows) this.contributions.set(path, rows = []);
        rows.push([key, entry]);
      }
    }
  }

  async update(app: App, changed: ReadonlySet<string>, cache?: VaultFactsPerFileCache): Promise<FindConflictsResult> {
    const result = this.initialized ? await this.applyChanges(app, changed, cache) : await this.build(app, cache);
    this.initialized = true;
    this.driftList = null;
    return result;
  }

  private async build(app: App, cache: VaultFactsPerFileCache | undefined): Promise<FindConflictsResult> {
    const scopeFiles: TFile[] = [];
    for (const file of app.vault.getMarkdownFiles()) {
      if (String(file.extension).toLowerCase() !== "md") continue;
      const record = this.recordFor(file, await getFrontmatter(app, file, cache), this.nextOrder++);
      const path = record.file.path;
      this.records.set(path, record);
      this.allPaths.add(path);
      this.pathsByBasename.set(record.file.basename, path);
      // Vault order, so a repeated plasmid alias keeps its last note, as
      // the full scanner does.
      let plasmid: { path: string; sequence: string | null } | undefined;
      for (const [buckets, key] of record.keys) {
        if (!key) continue;
        if (buckets === this.stocks) this.inventoryIds.add(key);
        else if (buckets === this.plasmids) this.plasmidByKey.set(key, plasmid ??= { path, sequence: null });
      }
      scopeFiles.push(record.file);
      if (scopeFiles.length % 500 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    this.primerLibraryPath = this.primerLibraryAt(app);
    this.lastUpdatedPaths = this.lastEvaluatedPaths = scopeFiles.length;
    const result = await computeConflicts(this.scopedApp(app, cache), undefined, {
      files: scopeFiles, pathsByBasename: this.pathsByBasename, allPaths: this.allPaths,
      inventoryIds: this.inventoryIds, plasmidByKey: this.plasmidByKey, primerLibrary: true, yieldEvery: 500,
    });
    // Every note was in scope, so the scanner's result is the whole result.
    this.duplicatePrimerNames = result.duplicatePrimerNames;
    this.coldResult = result;
    return result;
  }

  /** Fill the reverse maps and per-path rows that incremental updates need. */
  private indexColdBuild(): void {
    const result = this.coldResult;
    if (!result) return;
    this.coldResult = null;
    for (const record of this.records.values()) {
      for (const [buckets, key] of record.keys) bucketAdd(buckets, key, record.file.path);
    }
    this.recordContributions(result, []);
    for (const entry of result.duplicateBarcodes) this.duplicateBarcodes.set(entry.barcode, entry);
    for (const entry of result.duplicatePlasmidBasenames) this.duplicateBasenames.set(entry.basename, entry);
  }

  private async applyChanges(app: App, changed: ReadonlySet<string>, cache: VaultFactsPerFileCache | undefined): Promise<FindConflictsResult> {
    this.indexColdBuild();
    const affected = new Set<string>();
    const touchedBarcodes = new Set<string>();
    const touchedBasenames = new Set<string>();
    const mark = (record: ConflictFile): void => {
      this.affect(record, affected);
      for (const [buckets, key] of record.keys) {
        if (buckets === this.barcodes) touchedBarcodes.add(key);
        if (buckets === this.basenames) touchedBasenames.add(key);
      }
    };
    this.lastUpdatedPaths = changed.size;
    const previousOrders = new Map<string, number>();
    for (const path of changed) {
      const old = this.records.get(path);
      if (old) {
        previousOrders.set(path, old.order);
        mark(old);
        this.updateKeys(old, true);
        this.records.delete(path);
        this.allPaths.delete(path);
        this.contributions.delete(path);
      }
      affected.add(path);
    }
    for (const path of changed) {
      const file = app.vault.getAbstractFileByPath(path);
      if (!file || !("extension" in file) || String(file.extension).toLowerCase() !== "md") continue;
      const frontmatter = await getFrontmatter(app, file, cache);
      const record = this.recordFor(file as TFile, frontmatter, previousOrders.get(file.path) ?? this.records.get(file.path)?.order ?? this.nextOrder++);
      this.records.set(file.path, record);
      this.allPaths.add(file.path);
      this.updateKeys(record, false);
      mark(record);
      affected.add(file.path);
    }
    // Include surviving members when a barcode/basename group shrinks.
    for (const key of touchedBarcodes) this.barcodes.get(key)?.forEach((path) => affected.add(path));
    for (const key of touchedBasenames) this.basenames.get(key)?.forEach((path) => affected.add(path));
    const libraryPath = this.primerLibraryAt(app);
    const primerLibrary = libraryPath !== this.primerLibraryPath || !!libraryPath && changed.has(libraryPath);
    this.primerLibraryPath = libraryPath;
    const scopeFiles = [...affected].map((path) => this.records.get(path)).filter((r): r is ConflictFile => !!r)
      .sort((a, b) => a.order - b.order).map((r) => r.file);
    this.lastEvaluatedPaths = scopeFiles.length;
    const partial = await computeConflicts(this.scopedApp(app, cache), undefined, {
      files: scopeFiles, pathsByBasename: this.pathsByBasename, allPaths: this.allPaths,
      inventoryIds: this.inventoryIds, plasmidByKey: this.plasmidByKey, primerLibrary,
    });
    this.recordContributions(partial, scopeFiles);
    for (const key of touchedBarcodes) this.duplicateBarcodes.delete(key);
    for (const key of touchedBasenames) this.duplicateBasenames.delete(key);
    for (const entry of partial.duplicateBarcodes) if (touchedBarcodes.has(entry.barcode)) this.duplicateBarcodes.set(entry.barcode, entry);
    for (const entry of partial.duplicatePlasmidBasenames) if (touchedBasenames.has(entry.basename)) this.duplicateBasenames.set(entry.basename, entry);
    if (primerLibrary) this.duplicatePrimerNames = partial.duplicatePrimerNames;
    const result = emptyConflicts();
    const order = (path: string): number => this.records.get(path)?.order ?? 0;
    for (const path of [...this.contributions.keys()].sort((a, b) => order(a) - order(b))) {
      for (const [key, entry] of this.contributions.get(path)!) (result[key] as unknown[]).push(entry);
    }
    result.duplicateFeatureNames.sort((a, b) => a.plasmidPath.localeCompare(b.plasmidPath) || a.name.localeCompare(b.name));
    result.duplicateBarcodes = [...this.duplicateBarcodes.values()].sort((a, b) => a.barcode.localeCompare(b.barcode));
    result.duplicatePlasmidBasenames = [...this.duplicateBasenames.values()].sort((a, b) => a.basename.localeCompare(b.basename));
    result.duplicatePrimerNames = this.duplicatePrimerNames;
    result.summary.total = Object.values(result).reduce((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0);
    return result;
  }

  getDrift(): ConflictDriftEntry[] {
    if (!this.driftList) {
      const list: ConflictDriftEntry[] = [];
      for (const record of this.records.values()) {
        if (record.drift === undefined) record.drift = driftEntry(record);
        if (record.drift) list.push(record.drift);
      }
      this.driftList = list.sort((a, b) => a.notePath.localeCompare(b.notePath));
    }
    return [...this.driftList];
  }
}

function emptyConflicts(): FindConflictsResult {
  return {
    missingParents: [], brokenInventoryLinks: [], unbindingPrimers: [],
    featureOutOfBounds: [], duplicateBarcodes: [], duplicatePlasmidBasenames: [],
    duplicatePrimerNames: [], duplicateFeatureNames: [], summary: { total: 0 },
  };
}
