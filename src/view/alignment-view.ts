/**
 * alignment-view.ts — code block processor for the `alignment` block.
 *
 * Usage in a markdown note:
 *
 *   ```alignment
 *   mode: global          # "global" (Needleman-Wunsch) or "local" (Smith-Waterman)
 *   seqA: pUC19           # plasmid name in vault, or inline sequence
 *   seqB: pET28a          # plasmid name in vault, or inline sequence
 *   regionA: 1-500        # optional: region of seqA to align (1-based inclusive)
 *   regionB: 1-500        # optional: region of seqB to align
 *   ```
 *
 * Export: `renderAlignmentBlock` (named).
 */

import { App, MarkdownPostProcessorContext, MarkdownRenderChild, parseYaml, TFile } from "obsidian";
import { parsePlasmidBlock } from "../plasmid/parse";
import { needlemanWunschYielding, smithWatermanYielding, MAX_PAIRWISE_PLASMID_LENGTH, PAIRWISE_LENGTH_LIMIT_MESSAGE } from "../plasmid/align";
import { alignmentRowLabels, renderAlignment } from "../plasmid/alignment-render";
import {
  prepareCircularPairwiseAlignment, applyCircularPairwiseEvidence, chooseCircularPairwiseResult, consolidatePairwiseResult, type PairwiseSequenceSource,
} from "../plasmid/circular-pairwise-alignment";
import { renderCodeblockError } from "../plasmid/render";
import { coerceStringField } from "./yaml-coerce";
import { getMolBioPlugin } from "../plugin-id";
import { parseMsaRegionInput } from "./msa-result-overview";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";

// ────────────────────────────────────────────────────────────────────────────
// YAML body type
// ────────────────────────────────────────────────────────────────────────────

interface AlignmentBlockYaml {
  mode?: unknown;
  seqA?: unknown;
  seqB?: unknown;
  regionA?: unknown;
  regionB?: unknown;
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Handler for the `alignment` code block processor.
 *
 * Called by main.ts:
 *   this.registerMarkdownCodeBlockProcessor('alignment', (source, el, ctx) =>
 *     renderAlignmentBlock(source, el, ctx, this.app)
 *   );
 */
export async function renderAlignmentBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  app: App,
): Promise<void> {
  const aborter = new AbortController();
  const child = new MarkdownRenderChild(el);
  child.onunload = () => aborter.abort();
  ctx.addChild?.(child);
  try {
    await _renderAlignmentBlock(source, el, ctx, app, aborter.signal);
  } catch (err) {
    if (aborter.signal.aborted) return;
    renderCodeblockError(el, "alignment", `Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Inner implementation
// ────────────────────────────────────────────────────────────────────────────

async function _renderAlignmentBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  app: App,
  signal: AbortSignal,
): Promise<void> {
  // ── 1. Parse the YAML body ───────────────────────────────────────────────
  let yaml: AlignmentBlockYaml;
  try {
    const parsed = parseYaml(source);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      renderCodeblockError(el, "alignment", "alignment block body must be a YAML mapping (key: value pairs).");
      return;
    }
    yaml = parsed as AlignmentBlockYaml;
  } catch (e) {
    renderCodeblockError(el, "alignment", `YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // ── 2. Validate seqA and seqB ────────────────────────────────────────────
  const seqACoerced = coerceStringField(yaml.seqA, "seqA", "alignment");
  if (!seqACoerced.ok) { renderCodeblockError(el, "alignment", seqACoerced.error); return; }
  if (seqACoerced.value === "") {
    renderCodeblockError(el, "alignment", 'alignment block requires a non-empty "seqA:" field (plasmid name or inline sequence).');
    return;
  }
  const seqAInput = seqACoerced.value;

  const seqBCoerced = coerceStringField(yaml.seqB, "seqB", "alignment");
  if (!seqBCoerced.ok) { renderCodeblockError(el, "alignment", seqBCoerced.error); return; }
  if (seqBCoerced.value === "") {
    renderCodeblockError(el, "alignment", 'alignment block requires a non-empty "seqB:" field (plasmid name or inline sequence).');
    return;
  }
  const seqBInput = seqBCoerced.value;

  // ── 3. Resolve sequences (plasmid name → sequence, or use inline) ────────
  // Built only when a name misses link and basename resolution, then shared
  // by seqA and seqB.
  let plasmidsByName: Promise<ReadonlyMap<string, TFile>> | null = null;
  const loadPlasmidsByName = (): Promise<ReadonlyMap<string, TFile>> => (
    plasmidsByName ??= loadVaultPlasmids(app).then((entries) => (
      buildAlignmentPlasmidNameIndex(entries, app.vault.getMarkdownFiles())
    ))
  );
  const resolvedA = await resolveSequence(app, seqAInput, ctx.sourcePath, loadPlasmidsByName);
  if (resolvedA == null) {
    renderCodeblockError(el, "alignment", `Could not find plasmid "${seqAInput}" in the vault.`);
    return;
  }

  const resolvedB = await resolveSequence(app, seqBInput, ctx.sourcePath, loadPlasmidsByName);
  if (resolvedB == null) {
    renderCodeblockError(el, "alignment", `Could not find plasmid "${seqBInput}" in the vault.`);
    return;
  }

  const seqAFull = resolvedA.sequence;
  const seqBFull = resolvedB.sequence;

  // ── 4. Extract optional regions ──────────────────────────────────────────
  let seqA = seqAFull;
  if (yaml.regionA != null) {
    const regionACoerced = coerceStringField(yaml.regionA, "regionA", "alignment");
    if (!regionACoerced.ok) { renderCodeblockError(el, "alignment", regionACoerced.error); return; }
    const region = parseRegion(regionACoerced.value);
    if (!region) {
      renderCodeblockError(el, "alignment", `Invalid regionA format "${regionACoerced.value}". Expected "start-end" (e.g. "1-500").`);
      return;
    }
    const extracted = extractRegion(seqAFull, region.start, region.end, resolvedA.topology === "circular");
    if (!extracted) {
      renderCodeblockError(el, "alignment", `regionA "${regionACoerced.value}" is out of range for sequence of length ${seqAFull.length}.`);
      return;
    }
    seqA = extracted;
  }

  let seqB = seqBFull;
  if (yaml.regionB != null) {
    const regionBCoerced = coerceStringField(yaml.regionB, "regionB", "alignment");
    if (!regionBCoerced.ok) { renderCodeblockError(el, "alignment", regionBCoerced.error); return; }
    const region = parseRegion(regionBCoerced.value);
    if (!region) {
      renderCodeblockError(el, "alignment", `Invalid regionB format "${regionBCoerced.value}". Expected "start-end" (e.g. "1-500").`);
      return;
    }
    const extracted = extractRegion(seqBFull, region.start, region.end, resolvedB.topology === "circular");
    if (!extracted) {
      renderCodeblockError(el, "alignment", `regionB "${regionBCoerced.value}" is out of range for sequence of length ${seqBFull.length}.`);
      return;
    }
    seqB = extracted;
  }

  if (seqA.length === 0) {
    renderCodeblockError(el, "alignment", "seqA resolved to an empty sequence.");
    return;
  }
  if (seqB.length === 0) {
    renderCodeblockError(el, "alignment", "seqB resolved to an empty sequence.");
    return;
  }

  // ── 5. Determine mode ────────────────────────────────────────────────────
  let modeRaw = "global";
  if (yaml.mode != null) {
    const modeCoerced = coerceStringField(yaml.mode, "mode", "alignment");
    if (!modeCoerced.ok) { renderCodeblockError(el, "alignment", modeCoerced.error); return; }
    modeRaw = modeCoerced.value.toLowerCase();
  }
  if (modeRaw !== "global" && modeRaw !== "local") {
    renderCodeblockError(el, "alignment", `Unknown mode "${modeRaw}". Must be "global" or "local".`);
    return;
  }

  // ── 6. Guard against very large inputs ───────────────────────────────────
  if (seqA.length > MAX_PAIRWISE_PLASMID_LENGTH || seqB.length > MAX_PAIRWISE_PLASMID_LENGTH) {
    renderCodeblockError(el, "alignment", PAIRWISE_LENGTH_LIMIT_MESSAGE);
    return;
  }

  // ── 7. Run alignment ─────────────────────────────────────────────────────
  const prepared = prepareCircularPairwiseAlignment(
    resolvedA, resolvedB, yaml.regionA != null || yaml.regionB != null,
  );
  const kernel = modeRaw === "local" ? smithWatermanYielding : needlemanWunschYielding;
  const align = (b: string) => kernel(seqA, b, undefined, signal);
  const unrotated = await align(seqB);
  const chosen = prepared.rotationB
    ? chooseCircularPairwiseResult(
        unrotated, await align(prepared.sequenceB), prepared.rotationB, seqBFull.length,
      )
    : unrotated;
  const result = consolidatePairwiseResult(applyCircularPairwiseEvidence(chosen, prepared), modeRaw);

  if (signal.aborted) return;

  // ── 8. Render ─────────────────────────────────────────────────────────────
  // Read alignmentChunkSize from plugin settings so the codeblock respects
  // the same setting as the MSA modal and live-reflows when it changes.
  const plugin = getMolBioPlugin((app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins) as
    | { settings?: { alignmentChunkSize?: number } }
    | undefined;
  const basesPerLine = plugin?.settings?.alignmentChunkSize ?? 60;
  renderAlignment(el, result, {
    basesPerLine,
    labels: alignmentRowLabels(
      { name: resolvedA.name ?? "Sequence A", path: resolvedA.path },
      { name: resolvedB.name ?? "Sequence B", path: resolvedB.path },
    ),
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: resolve a seqA/seqB value to a DNA sequence string
// ────────────────────────────────────────────────────────────────────────────

/**
 * Given a user-supplied value:
 *   - If it looks like a DNA sequence (only A/T/G/C/N/- characters), return it as-is.
 *   - Otherwise, treat it as a plasmid name and look it up in the vault.
 *
 * Returns null if it was treated as a plasmid name but couldn't be found.
 * Returns sequence and source topology on success; inline DNA has no topology.
 */
async function resolveSequence(
  app: App,
  input: string,
  sourcePath: string,
  loadPlasmidsByName: () => Promise<ReadonlyMap<string, TFile>>,
): Promise<(PairwiseSequenceSource & { name?: string; path?: string }) | null> {
  const cleanedInput = input.replace(/\s+/g, "");

  // Always try vault lookup first — this allows plasmid names like "GATTACA"
  // or "ATGC" that would otherwise be misidentified as inline sequences.
  const file = await findPlasmidFileByName(app, input, sourcePath, loadPlasmidsByName);
  if (file) {
    const content = await app.vault.cachedRead(file);
    const blockSource = extractPlasmidBlock(content);
    if (blockSource) {
      const parseResult = parsePlasmidBlock(blockSource);
      if (parseResult.ok && parseResult.plasmid.sequence) {
        return {
          sequence: parseResult.plasmid.sequence, topology: parseResult.plasmid.topology,
          name: parseResult.plasmid.name || file.basename, path: file.path,
        };
      }
    }
  }

  // Fall back: if it looks like a DNA sequence (only A/T/G/C/N/- chars), use as-is.
  if (/^[ACGTNacgtn-]+$/.test(cleanedInput)) {
    return { sequence: cleanedInput.toUpperCase() };
  }

  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: find plasmid TFile by name
// ────────────────────────────────────────────────────────────────────────────

export function buildAlignmentPlasmidNameIndex(
  entries: readonly Pick<VaultPlasmid, "name" | "path">[],
  files: readonly TFile[],
): ReadonlyMap<string, TFile> {
  const index = new Map<string, TFile>();
  const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));
  // The old full scan returned the first matching note in vault order.
  for (const file of files) {
    const entry = entriesByPath.get(file.path);
    if (entry) {
      const key = entry.name.toLowerCase();
      if (!index.has(key)) index.set(key, file);
    }
  }
  return index;
}

export async function findPlasmidFileByName(
  app: App,
  targetName: string,
  sourcePath: string,
  loadPlasmidsByName: () => ReadonlyMap<string, TFile> | Promise<ReadonlyMap<string, TFile>>,
): Promise<TFile | null> {
  // Strategy 1: metadataCache link resolution
  const resolved = app.metadataCache.getFirstLinkpathDest(targetName, sourcePath);
  if (resolved instanceof TFile) return resolved;

  // Strategy 2: case-insensitive basename match
  const byBasename = app.vault.getMarkdownFiles().find(
    (f) => f.basename.toLowerCase() === targetName.toLowerCase(),
  );
  if (byBasename) return byBasename;

  // Strategy 3: plasmid block name: field, via the shared vault index, which
  // is invalidated by create/modify/rename/delete.
  return (await loadPlasmidsByName()).get(targetName.toLowerCase()) ?? null;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: extract ```plasmid block body from note content
// ────────────────────────────────────────────────────────────────────────────

function extractPlasmidBlock(content: string): string | null {
  try {
    return extractPlasmidBlockBody(content);
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: parse a region string like "1-500" or "1..500"
// ────────────────────────────────────────────────────────────────────────────

function parseRegion(regionStr: string): { start: number; end: number } | null {
  return parseMsaRegionInput(regionStr);
}

/**
 * Extract a sub-sequence by 1-based inclusive coordinates (wrapping across
 * origin when `circular` is true and `start > end`).
 */
function extractRegion(seq: string, start: number, end: number, circular = false): string | null {
  if (start < 1 || end < 1 || start > seq.length || end > seq.length) return null;
  if (start <= end) return seq.slice(start - 1, end);
  if (!circular) return null;
  return seq.slice(start - 1) + seq.slice(0, end);
}
