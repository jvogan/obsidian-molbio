/**
 * sanger-block-view.ts — Code block processor for ```sanger blocks.
 *
 * YAML body format:
 *   file: trace-name.ab1       # path to .ab1 file in vault
 *   reference: pUC19           # optional: plasmid name to align against
 *   region: 100:600            # optional: base call range to show (1-based inclusive)
 *
 * Renders a chromatogram inline in the markdown note. If `reference` is
 * specified, also runs a Smith-Waterman alignment and shows the result below.
 */

import { App, MarkdownPostProcessorContext, MarkdownRenderChild, parseYaml, TFile } from "obsidian";
import { MAX_AB1_BYTES, parseAb1 } from "../plasmid/ab1";
import { computeChromatogramLayout } from "../plasmid/chromatogram-layout";
import { renderChromatogram, updateChromatogram } from "../plasmid/chromatogram-render";
import { defaultTraceSamplesPerPixel } from "../plasmid/sanger-trace-review";
import { alignSangerTraceSlice } from "./sanger-msa/sanger-msa-aligner";
import { sangerPlacementLabel } from "../plasmid/sanger-alignment-policy";
import { renderAlignment } from "../plasmid/alignment-render";
import { parsePlasmidBlock } from "../plasmid/parse";
import { renderCodeblockError } from "../plasmid/render";
import { coerceStringField } from "./yaml-coerce";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { openSangerTraceReview } from "./sanger-trace-open";

// ────────────────────────────────────────────────────────────────────────────
// YAML schema
// ────────────────────────────────────────────────────────────────────────────

interface SangerBlockYaml {
  file?: unknown;
  reference?: unknown;
  region?: unknown;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/** Bounded painted viewport; the scroll width follows the trace or region. */
const CANVAS_WIDTH = 3000;
const TRACE_HEIGHT = 180;

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Handler for the `sanger` code block processor.
 *
 * Called by main.ts:
 *   this.registerMarkdownCodeBlockProcessor("sanger", (source, el, ctx) =>
 *     renderSangerBlock(source, el, ctx, this.app)
 *   );
 */
export async function renderSangerBlock(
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
    await _renderSangerBlock(source, el, ctx, app, aborter.signal);
  } catch (err) {
    if (aborter.signal.aborted) return;
    renderCodeblockError(el, "sanger", `Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Inner implementation
// ────────────────────────────────────────────────────────────────────────────

async function _renderSangerBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  app: App,
  signal: AbortSignal,
): Promise<void> {
  // ── 1. Parse YAML body ──────────────────────────────────────────────────
  let yaml: SangerBlockYaml;
  try {
    const parsed = parseYaml(source);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      renderCodeblockError(el, "sanger", "sanger block body must be a YAML mapping (key: value pairs).");
      return;
    }
    yaml = parsed as SangerBlockYaml;
  } catch (e) {
    renderCodeblockError(el, "sanger", `YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // ── 2. Validate required field ──────────────────────────────────────────
  const fileCoerced = coerceStringField(yaml.file, "file", "sanger");
  if (!fileCoerced.ok) { renderCodeblockError(el, "sanger", fileCoerced.error); return; }
  if (fileCoerced.value === "") {
    renderCodeblockError(el, "sanger", 'sanger block requires a non-empty "file:" field (path to .ab1 file in vault).');
    return;
  }

  const filePath = fileCoerced.value;

  // ── 3. Resolve the .ab1 file ───────────────────────────────────────────
  const ab1File = await resolveTraceFile(app, filePath, ctx.sourcePath);
  if (!ab1File) {
    renderCodeblockError(el, "sanger", `Could not find trace file "${filePath}" in the vault.`);
    return;
  }

  // ── 4. Read + parse ────────────────────────────────────────────────────
  if ((ab1File.stat?.size ?? 0) > MAX_AB1_BYTES) {
    renderCodeblockError(el, "sanger", "ABIF parse error: Trace is too large to import (32 MB limit).");
    return;
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await app.vault.readBinary(ab1File);
  } catch (e) {
    renderCodeblockError(el, "sanger", `Failed to read "${filePath}": ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  const parsed = parseAb1(buffer);
  if (!parsed.ok) {
    // Preserve per-error newlines. `.molbio-codeblock-error`
    // styles.css already declares `white-space: pre-wrap`, so blank-line
    // separated errors render as distinct paragraphs with their caret
    // alignment intact.
    renderCodeblockError(el, "sanger", `ABIF parse error: ${parsed.errors.join("\n\n")}`);
    return;
  }

  // ── 5. Optional region ────────────────────────────────────────────────
  let viewStart = 0;
  let baseStart = 0;
  let baseEnd   = parsed.baseCalls.length;

  if (yaml.region != null) {
    const regionStr = String(yaml.region).trim();
    const regionParsed = parseRegion(regionStr);
    if (!regionParsed) {
      renderCodeblockError(el, "sanger", `Invalid region "${yaml.region}". Expected "start:end" (1-based, e.g. "100:600").`);
      return;
    }
    baseStart = Math.max(0, regionParsed.start - 1);
    baseEnd   = Math.min(parsed.baseCalls.length, regionParsed.end);

    // Adjust viewStart to the first peak sample in the region
    if (parsed.baseCalls[baseStart]) {
      viewStart = Math.max(0, parsed.baseCalls[baseStart].peakPosition - 20);
    }
  }

  if (signal.aborted) return;

  // ── 6. Render chromatogram ─────────────────────────────────────────────
  const host = el.createDiv({ cls: "molbio-sanger-block" });

  // Mini header
  const header = host.createDiv({ cls: "molbio-sanger-block-header" });
  header.createSpan({
    cls: "molbio-sanger-block-filename",
    text: ab1File.name,
  });
  if (parsed.sampleName) {
    header.createSpan({
      cls: "molbio-sanger-block-sample",
      text: ` · ${parsed.sampleName}`,
    });
  }
  header.createSpan({
    cls: "molbio-sanger-block-stat",
    text: ` · ${parsed.baseCalls.length} bp`,
  });
  // The review view holds the whole trace, its quality strip and the alignment; this block shows a window of it.
  const openBtn = header.createEl("button", {
    cls: "molbio-sanger-block-open-btn",
    text: "Open trace →",
    attr: { type: "button", "aria-label": "Open trace → (open in review view)" },
  });

  const chromHost = host.createDiv({ cls: "molbio-chrom-host" });

  // The trace view's default zoom: calls 12 CSS px apart, from this read's
  // own call spacing. The host scrolls through the whole read (or region)
  // and one bounded viewport repaints at the scroll position.
  const samplesPerPixel = defaultTraceSamplesPerPixel(parsed.baseCalls);
  const lastCall = yaml.region != null ? parsed.baseCalls[baseEnd - 1] : undefined;
  const viewEnd = lastCall ? Math.min(parsed.traceLength, lastCall.peakPosition + 20) : parsed.traceLength;
  const scrollWidth = Math.max(1, Math.ceil((viewEnd - viewStart) / samplesPerPixel));
  const canvasWidth = Math.min(CANVAS_WIDTH, scrollWidth);
  const layoutFrom = (start: number) => computeChromatogramLayout(parsed, {
    canvasWidth,
    traceHeight: TRACE_HEIGHT,
    samplesPerPixel,
    viewStart: start,
    viewSamples: Math.ceil(canvasWidth * samplesPerPixel),
  });

  const { container, canvas, baseOverlay } = renderChromatogram(chromHost, {
    layout: layoutFrom(viewStart),
    canvasWidth,
    traceHeight: TRACE_HEIGHT,
  });
  const spacer = document.createElement("div");
  spacer.className = "molbio-sanger-block-scroll-spacer";
  spacer.style.width = `${scrollWidth}px`;
  spacer.style.height = `${TRACE_HEIGHT}px`;
  container.replaceWith(spacer);
  spacer.appendChild(container);
  if (scrollWidth > canvasWidth) {
    let frame = 0;
    chromHost.addEventListener("scroll", () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const left = Math.min(chromHost.scrollLeft, scrollWidth - canvasWidth);
        container.style.transform = `translateX(${left}px)`;
        updateChromatogram(canvas, baseOverlay, layoutFrom(viewStart + Math.floor(left * samplesPerPixel)), canvasWidth, TRACE_HEIGHT);
      });
    }, { passive: true });
  }

  // ── 7. Optional reference alignment ───────────────────────────────────
  let referencePath: string | undefined;
  openBtn.addEventListener("click", () => { void openSangerTraceReview(app, ab1File, referencePath); });
  if (yaml.reference != null) {
    const refCoerced = coerceStringField(yaml.reference, "reference", "sanger");
    if (!refCoerced.ok) { renderCodeblockError(el, "sanger", refCoerced.error); return; }
    const refName = refCoerced.value;
    if (refName !== "") {
      const refFile = await findPlasmidFile(app, refName, ctx.sourcePath);
      if (!refFile) {
        const warn = host.createDiv({ cls: "molbio-sanger-block-warning" });
        warn.setText(`Reference plasmid "${refName}" not found in vault.`);
      } else {
        referencePath = refFile.path;
        const refContent = await app.vault.cachedRead(refFile);
        const block = extractPlasmidBlock(refContent);
        if (!block) {
          const warn = host.createDiv({ cls: "molbio-sanger-block-warning" });
          warn.setText(`"${refName}" does not contain a plasmid block.`);
        } else {
          const refResult = parsePlasmidBlock(block);
          if (!refResult.ok || !refResult.plasmid.sequence) {
            const warn = host.createDiv({ cls: "molbio-sanger-block-warning" });
            warn.setText(`"${refName}" has no sequence attached.`);
          } else {
            const refSeq = refResult.plasmid.sequence;

            try {
              const { alignment: alignResult, readReversed } = await alignSangerTraceSlice(parsed, baseStart, baseEnd, refSeq, refResult.plasmid.topology, { signal });
              if (signal.aborted) return;
              const alignEl = host.createDiv({ cls: "molbio-sanger-block-alignment" });
              alignEl.createEl("h4", { text: `Alignment vs ${refName}` });
              if (parsed.untrusted || alignResult.placement?.status === "ambiguous" || alignResult.placement?.status === "unknown") {
                alignEl.createEl("p", { cls: "molbio-sanger-placement-warning", attr: { role: "alert" },
                  text: parsed.untrusted ? "Damaged trace. Excluded from evidence."
                    : sangerPlacementLabel(alignResult.placement, refResult.plasmid.topology === "circular" ? refSeq.length : undefined) + ". Excluded from evidence." });
              }
              const body = alignEl.createDiv();
              if (readReversed) alignEl.createEl("p", { text: "Reverse read: aligned as its reverse complement." });
              renderAlignment(body, alignResult);
            } catch (err) {
              if (signal.aborted) return;
              const warn = host.createDiv({ cls: "molbio-sanger-block-warning" });
              warn.setText(err instanceof RangeError ? err.message : `Alignment failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/** Find a .ab1 / .abi file by path or basename in the vault. */
async function resolveTraceFile(
  app: App,
  filePath: string,
  sourcePath: string,
): Promise<TFile | null> {
  // Try direct path
  const direct = app.vault.getAbstractFileByPath(filePath);
  if (direct instanceof TFile) return direct;

  // Try in Sanger/ subfolder
  const inSanger = app.vault.getAbstractFileByPath(`Sanger/${filePath}`);
  if (inSanger instanceof TFile) return inSanger;

  // Try link resolution
  const resolved = app.metadataCache.getFirstLinkpathDest(filePath, sourcePath);
  if (resolved instanceof TFile) return resolved;

  // Try case-insensitive basename scan
  const lowerPath = filePath.toLowerCase();
  const allFiles = app.vault.getFiles();
  for (const f of allFiles) {
    if (
      f.basename.toLowerCase() === lowerPath ||
      f.path.toLowerCase() === lowerPath ||
      f.name.toLowerCase() === lowerPath
    ) {
      return f;
    }
  }

  return null;
}

/** Find a plasmid markdown file by name. */
async function findPlasmidFile(
  app: App,
  name: string,
  sourcePath: string,
): Promise<TFile | null> {
  const resolved = app.metadataCache.getFirstLinkpathDest(name, sourcePath);
  if (resolved instanceof TFile) return resolved;

  const lowerName = name.toLowerCase();
  return (
    app.vault.getMarkdownFiles().find((f) => f.basename.toLowerCase() === lowerName) ?? null
  );
}

/** Extract the first ```plasmid block from markdown content. */
function extractPlasmidBlock(content: string): string | null {
  try {
    return extractPlasmidBlockBody(content);
  } catch {
    return null;
  }
}

/** Parse a "start:end" or "start-end" region string (1-based inclusive). */
function parseRegion(s: string): { start: number; end: number } | null {
  const m = s.trim().match(/^(\d+)\s*[:-]\s*(\d+)$/);
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end   = parseInt(m[2], 10);
  if (start < 1 || end < start) return null;
  return { start, end };
}
