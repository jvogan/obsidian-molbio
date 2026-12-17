/**
 * vault-sequence-index.ts — Lazy in-memory index of sequence-bearing vault notes.
 *
 * Pure parsing functions (no Obsidian imports) are exported for unit testing.
 * The VaultSequenceIndex class integrates with Obsidian's App to read files
 * and watch for changes.
 *
 * Index sources per note:
 *   - frontmatter.sequence field
 *   - ```fasta / ```fa codeblocks  → each FASTA entry
 *   - ```genbank / ```gb codeblocks → ORIGIN section
 *   - ```molbio-sanger-msa codeblocks → each inline reads: entry
 *   - ```molbio-sanger codeblocks → single inline sequence
 *
 * Plus loose binary files:
 *   - .ab1 / .abi Sanger trace files — surfaced as
 *     first-class sources so the picker can find them anywhere in the vault.
 */

import { parseFasta } from "./fasta";
import { parseAb1 } from "./ab1";
import { parseGenBank } from "./genbank";
import { parsePlasmidBlock } from "./parse";
import type { Feature } from "./types";
import type { SangerTemplateReference, SangerTemplateSource } from "./sanger-msa";
import { App, TFile, parseYaml, type EventRef } from "obsidian";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { computeVaultBinaryRevision } from "../vault-revision";
import type { SangerSourceRevision } from "./sanger-source-revision";

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Source kind for an IndexedSequence.
 *
 * `ab1` is for loose Sanger trace files. The
 * naming mirrors the codeblock kinds: a `kind: ab1` MSA read references a
 * vault .ab1 file by path; this `ab1` source means the .ab1 itself is a
 * first-class indexed citizen (file extension `.ab1` or `.abi`).
 */
export type SequenceSource = SangerTemplateSource;

export interface IndexedSequence {
  /** Exact trace bytes used by this index entry, checked when building. */
  sourceRevision?: Pick<SangerSourceRevision, "path" | "revision" | "signalFingerprint" | "untrusted">;
  name: string;
  sequence: string;
  length: number;
  source: SequenceSource;
  notePath: string;
  noteTitle: string;
  sourceLineNo: number;
  /** Source label/id, independent of DNA, annotations, and line positions. */
  blockId?: string;
  recordIndex?: number;
  topology?: "linear" | "circular";
  features?: Feature[];
  /** Stable ID of an inline MSA read, when its source supplies one. */
  sourceRecordId?: string;
  /** Same-named records without IDs cannot be distinguished after reordering. */
  ambiguousRecordIdentity?: boolean;
}

export function templateReferenceFromIndexedSequence(entry: IndexedSequence): SangerTemplateReference {
  const label = entry.source === "frontmatter" ? "sequence"
    : entry.source === "ab1" ? "trace"
    : entry.source === "plasmid-codeblock" ? `name:${entry.name}`
    : JSON.stringify(entry.sourceRecordId ? ["id", entry.sourceRecordId] : ["name", entry.name]);
  return {
    path: entry.notePath,
    source: entry.source,
    blockId: entry.blockId ?? sequenceBlockId(entry.source, [label]),
    recordIndex: entry.recordIndex ?? 0,
  };
}

function sequenceBlockId(source: SequenceSource, labels: string[]): string {
  return JSON.stringify([source, ...labels]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

export const NOTE_SIZE_LIMIT = 1_000_000; // 1 MB
export const LARGE_VAULT_THRESHOLD = 1_000; // notes — show progress bar above this

const DNA_RE = /^[ACGTNRYSWKMBDHVacgtnryswkmbdhv]+$/;
const PROGRESS_DEBOUNCE_MS = 300;

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Return basename (without extension) for a vault path. */
function noteTitle(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot === -1 ? base : base.slice(0, dot);
}

/**
 * Parse all code fences in a markdown document.
 * Returns an array of { lang, body, openLineNo } for each fenced block.
 * Uses a line-by-line scan to handle nested fences and edge cases reliably.
 */
function findCodeBlocks(
  content: string,
): Array<{ lang: string; body: string; openLineNo: number }> {
  const result: Array<{ lang: string; body: string; openLineNo: number }> = [];
  const lines = content.split("\n");

  let inBlock = false;
  let fenceMarker = "";
  let fenceLength = 0;
  let blockLang = "";
  let blockLines: string[] = [];
  let openLineNo = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!inBlock) {
      const m = line.match(/^(`{3,}|~{3,})(\S*)\s*$/);
      if (m) {
        inBlock = true;
        fenceMarker = m[1][0];
        fenceLength = m[1].length;
        blockLang = m[2].toLowerCase();
        blockLines = [];
        openLineNo = i + 1; // 1-based line number
      }
    } else {
      // Closing fence: same marker, same or greater length, nothing else.
      const close = line.match(/^(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fenceMarker && close[1].length >= fenceLength) {
        result.push({ lang: blockLang, body: blockLines.join("\n"), openLineNo });
        inBlock = false;
        fenceMarker = "";
        fenceLength = 0;
        blockLines = [];
      } else {
        blockLines.push(line);
      }
    }
  }

  return result;
}

/** Include invalid blocks when deciding whether an old unnamed reference is unique. */
export function countPlasmidSequenceBlocks(content: string): number {
  return findCodeBlocks(content).filter((block) => block.lang === "plasmid").length;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-format block parsers (pure, no Obsidian)
// ─────────────────────────────────────────────────────────────────────────────

function parseFastaBlock(
  body: string,
  notePath: string,
  lineNo: number,
): IndexedSequence[] {
  const result = parseFasta(body);
  if (!result.ok || result.records.length === 0) return [];
  const title = noteTitle(notePath);
  return result.records
    .filter((r) => r.sequence && DNA_RE.test(r.sequence.toUpperCase()))
    .map((r) => ({
      name: r.name || "(unnamed)",
      sequence: r.sequence.toUpperCase(),
      length: r.sequence.length,
      source: "fasta-codeblock",
      notePath,
      noteTitle: title,
      sourceLineNo: lineNo,
    }));
}

function parseGenBankBlock(
  body: string,
  notePath: string,
  lineNo: number,
): IndexedSequence[] {
  const title = noteTitle(notePath);

  const parsed = parseGenBank(body);
  if (!parsed.ok || !parsed.plasmid?.sequence) return [];
  const plasmid = parsed.plasmid;
  return [{
    name: plasmid.name || title,
    sequence: plasmid.sequence!.toUpperCase(),
    length: plasmid.sequence!.length,
    source: "genbank-codeblock",
    notePath,
    noteTitle: title,
    sourceLineNo: lineNo,
    topology: plasmid.topology,
    features: plasmid.features,
  }];
}

/**
 * Parse a molbio-sanger-msa block → one IndexedSequence per inline reads: entry.
 * Only `kind: inline` entries with explicit `sequence:` fields are indexed;
 * `kind: ab1` and `kind: fasta` entries require vault lookups we skip here.
 */
function parseSangerMsaBlock(
  body: string,
  notePath: string,
  lineNo: number,
): IndexedSequence[] {
  let parsed: unknown;
  try { parsed = parseYaml(body); } catch { return []; }
  const reads = (parsed as { reads?: unknown } | null)?.reads;
  if (!Array.isArray(reads)) return [];
  const result: IndexedSequence[] = [];
  for (const [recordIndex, read] of reads.entries()) {
    if (!read || typeof read !== "object" || typeof read.sequence !== "string") continue;
    const sequence = read.sequence.toUpperCase();
    if (!sequence || !DNA_RE.test(sequence)) continue;
    result.push({
      name: typeof read.name === "string" ? read.name : "(unnamed)",
      sequence,
      length: sequence.length,
      source: "msa-reads",
      notePath,
      noteTitle: noteTitle(notePath),
      sourceLineNo: lineNo,
      recordIndex,
      sourceRecordId: typeof read.id === "string" ? read.id : undefined,
    });
  }
  return result;
}

function parseSangerBlock(
  body: string,
  notePath: string,
  lineNo: number,
): IndexedSequence[] {
  const title = noteTitle(notePath);
  const seqMatch = body.match(/^sequence:\s*([ACGTNRYSWKMBDHVacgtnryswkmbdhv]+)\s*$/mi);
  if (!seqMatch) return [];
  const seq = seqMatch[1].toUpperCase();
  if (!DNA_RE.test(seq)) return [];
  const nameMatch = body.match(/^name:\s*(.+)\s*$/m);
  const name = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : title;
  return [
    {
      name,
      sequence: seq,
      length: seq.length,
      source: "sanger-codeblock",
      notePath,
      noteTitle: title,
      sourceLineNo: lineNo,
    },
  ];
}

/**
 * Parse a raw .ab1 buffer into a single IndexedSequence.
 *
 * The parser returns a `{ baseCalls, sampleName }` shape; we concatenate the
 * called bases (uppercase A/C/G/T/N) into a single sequence string and use
 * the SMPL:1 sample name when present, falling back to the file stem.
 *
 * Pure — no Obsidian imports — so the caller (VaultSequenceIndex) handles the
 * binary read via `app.vault.readBinary(file)`.
 *
 * Returns an empty array on parse failure (file too short, invalid magic,
 * truncated trace) so the indexer can silently skip broken files instead of
 * surfacing them as zero-length entries.
 */
export function parseAb1Buffer(
  buffer: ArrayBuffer,
  filePath: string,
): IndexedSequence[] {
  const stem = noteTitle(filePath);
  let result;
  try {
    result = parseAb1(buffer);
  } catch {
    return [];
  }
  if (!result.ok || result.baseCalls.length === 0) return [];

  const seq = result.baseCalls
    .map((bc) => bc.base.toUpperCase())
    .join("");
  if (!seq) return [];

  // Reuse the existing DNA validator. .ab1 base calls are A/C/G/T/N + IUPAC
  // ambiguities + occasional '-'; we exclude '-' here because the indexer's
  // pure invariant (all sequence chars must be in DNA_RE) keeps downstream
  // alignment math sane. ParsedSequence already strips '-' before display.
  const cleaned = seq.replace(/-/g, "N");
  if (!DNA_RE.test(cleaned)) return [];

  const name = result.sampleName.trim() || stem;

  return [
    {
      name,
      sequence: cleaned,
      length: cleaned.length,
      source: "ab1",
      sourceRevision: { path: filePath, revision: computeVaultBinaryRevision(buffer),
        signalFingerprint: result.signalFingerprint, untrusted: result.untrusted },
      notePath: filePath,
      noteTitle: stem,
      sourceLineNo: 1,
      blockId: sequenceBlockId("ab1", ["trace"]),
      recordIndex: 0,
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Public pure API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse a single note's markdown content into IndexedSequence entries.
 *
 * @param content - Raw markdown text of the note.
 * @param notePath - Vault path (used as unique key and for extracting note title).
 * @param frontmatterSeq - Optional legacy override for callers that already
 *   have a frontmatter sequence. VaultSequenceIndex itself intentionally does
 *   not pass this value: it parses the authoritative frontmatter from the
 *   same source bytes as the rest of the note.
 */
export function parseNoteForSequences(
  content: string,
  notePath: string,
  frontmatterSeq?: string | null,
): IndexedSequence[] {
  const result: IndexedSequence[] = [];
  const title = noteTitle(notePath);

  // 1. Frontmatter sequence
  let fmSeq = frontmatterSeq;
  if (fmSeq === undefined) {
    // Parse the frontmatter from these exact source bytes. This keeps quoted,
    // folded, and otherwise valid YAML sequence values on the same authority
    // path as the codeblocks below, without consulting metadataCache.
    const fm = parseSourceFrontmatter(content).frontmatter;
    const sourceSequence = fm?.sequence;
    if (typeof sourceSequence === "string") fmSeq = sourceSequence;
  }
  if (fmSeq && DNA_RE.test(fmSeq.toUpperCase())) {
    result.push({
      name: title,
      sequence: fmSeq.toUpperCase(),
      length: fmSeq.length,
      source: "frontmatter",
      notePath,
      noteTitle: title,
      sourceLineNo: 1,
      blockId: sequenceBlockId("frontmatter", ["sequence"]),
      recordIndex: 0,
    });
  }

  // 2. Code blocks
  const blocks = findCodeBlocks(content);
  for (const { lang, body, openLineNo } of blocks) {
    let entries: IndexedSequence[] = [];
    let explicitBlockId: string | undefined;
    switch (lang) {
      case "plasmid": {
        const parsed = parsePlasmidBlock(body);
        if (!parsed.ok || !parsed.plasmid.sequence) break;
        const plasmid = parsed.plasmid;
        explicitBlockId = sequenceBlockId("plasmid-codeblock", [plasmid.id ? `id:${plasmid.id}` : `name:${plasmid.name}`]);
        entries = [{ name: plasmid.name, sequence: plasmid.sequence!, length: plasmid.length,
          source: "plasmid-codeblock", notePath, noteTitle: title, sourceLineNo: openLineNo,
          topology: plasmid.topology, features: plasmid.features }];
        break;
      }
      case "fasta":
      case "fa":
        entries = parseFastaBlock(body, notePath, openLineNo);
        break;
      case "genbank":
      case "gb":
        entries = parseGenBankBlock(body, notePath, openLineNo);
        break;
      case "molbio-sanger-msa":
        entries = parseSangerMsaBlock(body, notePath, openLineNo);
        break;
      case "molbio-sanger":
        entries = parseSangerBlock(body, notePath, openLineNo);
        break;
    }
    if (entries.length === 0) continue;
    const labels = entries.map((entry) => JSON.stringify(entry.sourceRecordId ? ["id", entry.sourceRecordId] : ["name", entry.name]));
    const labelCounts = new Map<string, number>();
    for (const label of labels) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    const blockId = explicitBlockId ?? sequenceBlockId(entries[0].source, labels);
    result.push(...entries.map((entry, recordIndex) => ({
      ...entry, blockId, recordIndex: entry.recordIndex ?? recordIndex,
      topology: entry.topology ?? "linear", features: entry.features ?? [],
      ambiguousRecordIdentity: labelCounts.get(labels[recordIndex])! > 1,
    })));
  }

  return result;
}

/**
 * Fuzzy-match entries against a query string.
 * Matches exact vault path, note title, and sequence name (case-insensitive).
 * Falls back to character-subsequence matching for partial queries.
 */
export function fuzzyMatchSequences(
  entries: IndexedSequence[],
  query: string,
): IndexedSequence[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;

  const matches = entries.filter((e) => {
    const haystack = `${e.notePath} ${e.noteTitle} ${e.name}`.toLowerCase();
    if (haystack.includes(q)) return true;
    // Character-subsequence fallback
    let qi = 0;
    for (let i = 0; i < haystack.length && qi < q.length; i++) {
      if (haystack[i] === q[qi]) qi++;
    }
    return qi === q.length;
  });
  const rank = (entry: IndexedSequence): number => {
    const baseName = entry.notePath.split("/").pop()?.toLowerCase() ?? "";
    const fileName = baseName.replace(/\.[^.]+$/, "");
    const title = entry.noteTitle.toLowerCase();
    const name = entry.name.toLowerCase();
    if (fileName === q || baseName === q) return 0;
    if (fileName.startsWith(q) || baseName.startsWith(q)) return 1;
    if (title === q || name === q) return 2;
    if (title.startsWith(q) || name.startsWith(q)) return 3;
    if (fileName.includes(q) || title.includes(q) || name.includes(q)) return 4;
    return 5;
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}

/**
 * Filter entries to the given source types.
 * Returns all entries when sources is empty.
 */
export function filterBySource(
  entries: IndexedSequence[],
  sources: ReadonlySet<SequenceSource>,
): IndexedSequence[] {
  if (sources.size === 0) return entries;
  return entries.filter((e) => sources.has(e.source));
}

// ─────────────────────────────────────────────────────────────────────────────
// VaultSequenceIndex — Obsidian-aware class
// ─────────────────────────────────────────────────────────────────────────────

const VAULT_SEQUENCE_SCAN_UI_YIELD_INTERVAL = 25;
const RECENT_SEQUENCE_FILE_BYPASS_MS = 2 * 60 * 1000;

function waitForUiTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Cheap metadata-cache prefilter for VaultSequenceIndex.build().
 * Skips reading note bodies whose cached metadata proves they cannot
 * contain sequence data (no frontmatter sequence and no code blocks),
 * mirroring shouldReadFileForPlasmid in vault-utils.ts.
 */
function shouldReadFileForSequences(app: App, file: TFile): boolean {
  if (!app) return false;
  // The metadata cache can lag a just-written note; read fresh files directly
  // (same two-minute rule as the plasmid index prefilter).
  if (Date.now() - (file.stat?.mtime ?? 0) < RECENT_SEQUENCE_FILE_BYPASS_MS) return true;
  const cache = app.metadataCache?.getFileCache(file);
  // Conservative fallback: if metadataCache is not populated yet or unavailable, read the file.
  if (!cache) return true;

  // Frontmatter sequence check
  if (
    cache.frontmatter &&
    cache.frontmatter.sequence != null &&
    String(cache.frontmatter.sequence).trim().length > 0
  ) {
    return true;
  }

  const sections = cache.sections;
  // Conservative fallback: if metadataCache has no sections array, read the file.
  if (!sections) return true;

  // If any section is a code block, the note may contain FASTA/GenBank/Sanger blocks.
  for (const sec of sections) {
    if (sec.type === "code") return true;
  }

  return false;
}

export class VaultSequenceIndex {
  private readonly app: App;
  private _entriesByPath = new Map<string, IndexedSequence[]>();
  private _built = false;
  private readonly _debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _eventRefs: EventRef[] = [];
  private readonly _pathGenerations = new Map<string, number>();
  private _changeEpoch = 0;
  private _lifecycleEpoch = 0;

  constructor(app: App) {
    this.app = app;
  }

  get isBuilt(): boolean {
    return this._built;
  }

  get entries(): IndexedSequence[] {
    return [...this._entriesByPath.values()].flat();
  }

  /**
   * Build the full vault index. Skips notes > NOTE_SIZE_LIMIT bytes.
   * Calls onProgress(indexed, total) when vault has > LARGE_VAULT_THRESHOLD files.
   *
   * Also scans loose `.ab1` / `.abi` Sanger trace files
   * across the vault and surfaces each as an IndexedSequence with
   * `source: "ab1"`. The .ab1 pass runs AFTER the markdown pass so progress
   * reporting includes both batches in the denominator.
   */
  async build(
    onProgress?: (indexed: number, total: number) => void,
  ): Promise<void> {
    const lifecycleEpoch = this._lifecycleEpoch;
    for (let attempt = 0; attempt < 4; attempt++) {
      const changeEpoch = this._changeEpoch;
      const mdFiles = this.app.vault.getMarkdownFiles();
      const ab1Files = this._collectAb1Files();
      const totalFiles = mdFiles.length + ab1Files.length;
      const result: IndexedSequence[] = [];
      const reportProgress = onProgress && totalFiles > LARGE_VAULT_THRESHOLD;

      for (let i = 0; i < mdFiles.length; i++) {
        if (i > 0 && i % VAULT_SEQUENCE_SCAN_UI_YIELD_INTERVAL === 0) {
          await waitForUiTurn();
          if (this._lifecycleEpoch !== lifecycleEpoch) return;
          if (this._changeEpoch !== changeEpoch) break;
        }

        if (reportProgress) onProgress(i, totalFiles);

        const file = mdFiles[i];
        if ((file.stat?.size ?? 0) > NOTE_SIZE_LIMIT) continue;
        if (!shouldReadFileForSequences(this.app, file)) continue;

        try {
          const content = typeof this.app.vault.cachedRead === "function"
            ? await this.app.vault.cachedRead(file)
            : await this.app.vault.read(file);
          // Sequence and frontmatter must come from one captured source
          // snapshot. MetadataCache may still describe the previous version
          // when a vault modify event arrives, which can otherwise make the
          // same note expose a stale frontmatter sequence beside fresh body
          // codeblocks.
          const seqs = parseNoteForSequences(content, file.path);
          result.push(...seqs);
        } catch {
          // Skip unreadable files
        }
      }

      for (let i = 0; i < ab1Files.length; i++) {
        if (i > 0 && i % VAULT_SEQUENCE_SCAN_UI_YIELD_INTERVAL === 0) {
          await waitForUiTurn();
          if (this._lifecycleEpoch !== lifecycleEpoch) return;
          if (this._changeEpoch !== changeEpoch) break;
        }

        if (reportProgress) onProgress(mdFiles.length + i, totalFiles);
        const file = ab1Files[i];
        if ((file.stat?.size ?? 0) > NOTE_SIZE_LIMIT) continue;
        try {
          const buffer = await this.app.vault.readBinary(file);
          const seqs = parseAb1Buffer(buffer, file.path);
          result.push(...seqs);
        } catch {
          // Skip unreadable / un-parseable .ab1 files (e.g. truncated downloads).
        }
      }

      if (this._lifecycleEpoch !== lifecycleEpoch) return;
      // A watched create/delete/rename/modify occurred during the scan. Retry
      // from a fresh file list instead of overwriting a newer incremental
      // result with the stale full-build snapshot.
      if (this._changeEpoch !== changeEpoch) continue;
      this._entriesByPath = new Map();
      for (const entry of result) {
        const entries = this._entriesByPath.get(entry.notePath) ?? [];
        entries.push(entry);
        this._entriesByPath.set(entry.notePath, entries);
      }
      this._built = true;
      if (reportProgress) onProgress(totalFiles, totalFiles);
      return;
    }
    throw new Error("Vault sequences changed repeatedly while the index was building; retry when vault activity settles.");
  }

  /**
   * Enumerate all .ab1 / .abi files in the vault.
   *
   * `getFiles()` returns all loaded files (md + binaries); we filter by
   * extension. The Obsidian API exposes `extension` lowercase, no dot — so
   * we compare against the bare keys "ab1" / "abi".
   *
   * Defensive: returns [] when the vault adapter doesn't expose `getFiles`
   * (older mock vaults in legacy tests, or trimmed test doubles). Production
   * Obsidian always has it.
   */
  private _collectAb1Files(): TFile[] {
    const getFiles = (this.app.vault as { getFiles?: () => TFile[] }).getFiles;
    if (typeof getFiles !== "function") return [];
    return getFiles.call(this.app.vault).filter(
      (f) => f.extension === "ab1" || f.extension === "abi",
    );
  }

  /**
   * Watch every vault lifecycle event that can change sequence membership.
   * Per-path debounce/token state keeps unrelated edits independent and makes
   * late reads harmless; delete is reflected immediately, while create,
   * modify, and rename parse the final file state after the debounce.
   */
  watch(): void {
    if (this._eventRefs.length > 0) return;
    const queue = (file: unknown): void => {
      if (!(file instanceof TFile) || !this._isSupportedFile(file)) return;
      this._changeEpoch += 1;
      const token = this._invalidatePath(file.path);
      this._scheduleReindex(file, file.path, token);
    };
    this._eventRefs.push(this.app.vault.on("modify", queue));
    this._eventRefs.push(this.app.vault.on("create", queue));
    this._eventRefs.push(this.app.vault.on("delete", (file) => {
      if (file instanceof TFile && !this._isSupportedFile(file)) return;
      this._changeEpoch += 1;
      this._invalidatePath(file.path, !(file instanceof TFile));
    }));
    this._eventRefs.push(this.app.vault.on("rename", (file, oldPath) => {
      const folder = !(file instanceof TFile);
      const oldSupported = /\.(?:md|ab1|abi)$/iu.test(oldPath);
      const newSupported = file instanceof TFile && this._isSupportedFile(file);
      if (!folder && !oldSupported && !newSupported) return;
      this._changeEpoch += 1;
      this._invalidatePath(oldPath, folder);
      if (folder) {
        for (const child of [...this.app.vault.getMarkdownFiles(), ...this._collectAb1Files()]) {
          if (child.path.startsWith(file.path + "/")) queue(child);
        }
      } else queue(file);
    }));
  }

  /**
   * Remove all indexed entries for a note path.
   * Forces re-indexing on the next file-save event (via watch()).
   */
  invalidate(notePath: string): void {
    this._changeEpoch += 1;
    this._invalidatePath(notePath);
  }

  private _invalidatePath(notePath: string, descendants = false): number {
    if (descendants) {
      for (const path of new Set([...this._entriesByPath.keys(), ...this._pathGenerations.keys()])) {
        if (path.startsWith(notePath + "/")) this._invalidatePath(path);
      }
    }
    const timer = this._debounceTimers.get(notePath);
    if (timer !== undefined) {
      clearTimeout(timer);
      this._debounceTimers.delete(notePath);
    }
    const token = (this._pathGenerations.get(notePath) ?? 0) + 1;
    this._pathGenerations.set(notePath, token);
    this._entriesByPath.delete(notePath);
    return token;
  }

  private _scheduleReindex(file: TFile, path: string, token: number): void {
    const lifecycleEpoch = this._lifecycleEpoch;
    const timer = setTimeout(() => {
      this._debounceTimers.delete(path);
      void this._reindexFile(file, path, token, lifecycleEpoch);
    }, PROGRESS_DEBOUNCE_MS);
    this._debounceTimers.set(path, timer);
  }

  private _isSupportedFile(file: TFile): boolean {
    return file.extension === "md" || file.extension === "ab1" || file.extension === "abi";
  }

  private async _reindexFile(file: TFile, path: string, token: number, lifecycleEpoch: number): Promise<void> {
    if (file.stat.size > NOTE_SIZE_LIMIT) return;
    let seqs: IndexedSequence[] = [];
    try {
      if (file.extension === "ab1" || file.extension === "abi") {
        const buffer = await this.app.vault.readBinary(file);
        seqs = parseAb1Buffer(buffer, path);
      } else {
        const content = await this.app.vault.read(file);
        // See build(): derive frontmatter from this exact source read rather
        // than from a potentially lagging metadata-cache snapshot.
        seqs = parseNoteForSequences(content, path);
      }
    } catch {
      seqs = [];
    }
    if (
      this._lifecycleEpoch !== lifecycleEpoch
      || this._pathGenerations.get(path) !== token
      || file.path !== path
    ) return;
    if (seqs.length > 0) this._entriesByPath.set(path, seqs);
  }

  /** Unregister event listeners. Call when the consumer is torn down. */
  destroy(): void {
    this._lifecycleEpoch += 1;
    for (const ref of this._eventRefs.splice(0)) this.app.vault.offref(ref);
    for (const timer of this._debounceTimers.values()) clearTimeout(timer);
    this._debounceTimers.clear();
  }
}
