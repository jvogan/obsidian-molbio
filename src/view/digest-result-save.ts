import { writeWithPrivateOwnership, captureStandaloneExportPrivacy, prepareStandaloneReportSave, type StandaloneExportPrivacy } from "../standalone-export-privacy";
/** Shared digest Save writer: the UI and bridge persist identical report/PNG artifacts. */
import { CreatedOutputPartialCommitError, deleteUnchangedCreatedOutput } from "../vault-created-output";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";
import type { App, TFile } from "obsidian";
import { configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, sanitizeVaultSegment } from "../vault-names";
import { generatedFolder } from "../molbio-folders";
import { buildDigestExportReportNote, type DigestReportArtifact } from "../plasmid/digest-report";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { digestGelBpToY, type DigestGelLayout } from "../plasmid/digest-gel-layout";
import { buildDigestGelExportSvg, DIGEST_GEL_EXPORT_COLORS } from "../plasmid/digest-gel-export";
import type { simulateDigest } from "../plasmid/digest";
import type { Enzyme } from "../plasmid/restrict";
import type { ResultSourceRevision } from "../result-source-revision";
import { sha256HexFromBytes } from "../notebook-checksum";

// Nominal NEB ladder bands and effective separation ranges (Thermo Fisher MAN0012614).
const SHORT_LADDER = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1200, 1517];
export const GEL_LADDERS = { "1 kb Plus": [...SHORT_LADDER, 2000, 3000, 4000, 5000, 6000, 8000, 10000], "100 bp": SHORT_LADDER };
export const AGAROSE_RANGES = { "0.8": [800, 10000], "1.0": [400, 8000], "1.5": [200, 3000], "2.0": [100, 2000] };

/** Schematic migration relative to the 1% log scale, with fixed lane endpoints. */
export function digestMigrationY(y: number, { config }: DigestGelLayout, agarose: keyof typeof AGAROSE_RANGES = "1.0"): number {
  if (agarose === "1.0") return y;
  const span = config.height - config.paddingTop - config.paddingBottom;
  return config.paddingTop + span * Math.pow(Math.max(0, (y - config.paddingTop) / span), Number(agarose));
}

/** Keep the collision-spaced labels anchored to their migrating sample bands. */
export function positionDigestBands(svg: SVGSVGElement, layout: DigestGelLayout, bands: readonly SVGRectElement[], mapY: (y: number) => number): void {
  bands.forEach((rect, i) => {
    const band = layout.displayBands[i];
    rect.setAttribute("y", (mapY(band.y) - Math.max(3, band.height * 1.4) / 2).toFixed(2));
  });
  svg.querySelectorAll("path").forEach((leader, i) => {
    const path = leader.getAttribute("d");
    if (!path || !layout.labels[i]) return;
    const y = mapY(layout.labels[i].sourceY);
    leader.setAttribute("d", path.replace(/^(M [^ ]+) [^ ]+ (L [^ ]+) [^ ]+/, `$1 ${y} $2 ${y}`));
  });
}

export function replaceDigestLadder(svg: SVGSVGElement, ladderBand: SVGRectElement, ladderLabel: SVGTextElement,
  layout: DigestGelLayout, ladder: keyof typeof GEL_LADDERS, mapY = (y: number) => y): void {
  const doc = svg.ownerDocument;
  const svgNS = "http://www.w3.org/2000/svg";
  const markers = GEL_LADDERS[ladder].filter(bp => bp >= layout.scale.scaleMin && bp <= layout.scale.scaleMax);
  const group = doc.createElementNS(svgNS, "g");
  setSvgAccessibleLabel(group, ladder + " ladder (bp)", group);
  // On screen only (the dialog marks its panel): a short tick joins each labelled size to its band. The tick is a
  // line, not a rect, so the group's rects stay one per marker, the same set the saved image draws. It sits just
  // before its label, which is how setDigestLadderLabelHidden finds it.
  const panel = svg.querySelector(".molbio-digest-gel-bg");
  const panelX = Number(panel?.getAttribute("x") ?? 0);
  const markerY = (bp: number) => mapY(digestGelBpToY(bp, layout.scale, layout.config));
  // A size label's middle sits on its band (and its tick): the baseline drops 0.35 of the
  // font size, as in the exported gel and the dialog's first drawing.
  const labelSize = Number(ladderLabel.getAttribute("font-size"));
  const labelDrop = labelSize > 0 ? labelSize * 0.35 : 4;
  // Give the standard reference sizes first choice of space before labelling intermediate bands.
  const positions: number[] = [];
  const labelled = new Set<number>();
  for (const bp of [...layout.visibleLadderBands, ...markers.slice().reverse()]) {
    if (!markers.includes(bp) || labelled.has(bp)) continue;
    const y = markerY(bp);
    if (positions.some(other => Math.abs(y - other) < 20)) continue;
    labelled.add(bp);
    positions.push(y);
  }
  for (const bp of markers.reverse()) {
    const y = markerY(bp);
    const band = ladderBand.cloneNode(false) as SVGRectElement;
    band.setAttribute("y", String(y - Number(band.getAttribute("height")) / 2));
    group.appendChild(band);
    if (labelled.has(bp)) {
      if (panel) {
        const tick = doc.createElementNS(svgNS, "line");
        tick.setAttribute("class", "molbio-digest-gel-tick");
        tick.setAttribute("x1", String(panelX - 6));
        tick.setAttribute("x2", String(panelX - 1));
        tick.setAttribute("y1", String(y));
        tick.setAttribute("y2", String(y));
        tick.setAttribute("stroke", "currentColor");
        tick.setAttribute("stroke-width", "1");
        tick.setAttribute("aria-hidden", "true");
        group.appendChild(tick);
      }
      const label = ladderLabel.cloneNode(false) as SVGTextElement;
      label.setAttribute("y", String(Number((y + labelDrop).toFixed(2))));
      label.textContent = bp >= 1000 ? `${bp / 1000} kb` : `${bp} bp`;
      group.appendChild(label);
    }
  }
  svg.querySelectorAll(".molbio-digest-gel-ladder, .molbio-digest-gel-ladder-label, [data-gel-ladder]").forEach(node => node.remove());
  group.setAttribute("data-gel-ladder", "");
  svg.appendChild(group);
  const desc = svg.querySelector("desc");
  if (desc?.textContent) desc.textContent = desc.textContent.replace(/log-scale ladder \([^)]*\)/,
    `${ladder} ladder (${markers.join(", ")} bp)`);
}

/** Hide or show a ladder size label together with the tick drawn just before it, so no tick outlives its label. */
export function setDigestLadderLabelHidden(label: SVGTextElement, hidden: boolean): void {
  const tick = label.previousElementSibling;
  for (const node of tick?.classList.contains("molbio-digest-gel-tick") ? [tick, label] : [label]) {
    if (hidden) node.setAttribute("visibility", "hidden");
    else node.removeAttribute("visibility");
  }
}

export interface DigestResultSaveSnapshot {
  ladder?: keyof typeof GEL_LADDERS;
  agarose?: keyof typeof AGAROSE_RANGES;
  sourceName: string;
  sourceTopology: "circular" | "linear";
  sourceLength: number;
  sourceRevision: ResultSourceRevision;
  methylationContext: string;
  enzymes: readonly (Enzyme & { siteCount: number })[];
  digest: ReturnType<typeof simulateDigest>;
}
export function digestResultFileStem(snapshot: { sourceName: string; enzymes: readonly Pick<Enzyme, "name">[] }, suffix: string): string {
  const names = snapshot.enzymes.map((enzyme) => enzyme.name);
  const part = names.length === 0 ? "" : names.length <= 3 ? `-${names.join("-")}` : `-${names.length}-enzyme`;
  return sanitizeVaultSegment(`${snapshot.sourceName}${part}-${suffix}`, suffix);
}
export function digestResultPaths(app: App, snapshot: DigestResultSaveSnapshot) {
  return {
    reportPath: findUnusedVaultPath(app, `${configuredReportFolder(app)}/${digestResultFileStem(snapshot, "digest")}.report.md`),
    gelPath: findUnusedVaultPath(app, `${generatedFolder(app, "Exports")}/${digestResultFileStem(snapshot, "digest-gel")}.png`),
  };
}
/** Decide before rasterization, folders or payload writes; never save an empty receipt. */
export async function prepareDigestReportPrivacy(app: App, snapshot: DigestResultSaveSnapshot, privacy: StandaloneExportPrivacy): Promise<StandaloneExportPrivacy> {
  const sourceName = privacy.label(snapshot.sourceName);
  const enzymes = snapshot.enzymes.map(enzyme => ({ ...enzyme, name: privacy.label(enzyme.name) }));
  return prepareStandaloneReportSave(app, privacy, buildDigestExportReportNote({
    ...snapshot.digest, sourceName, sourceNotePath: snapshot.sourceRevision.path,
    sourceRevision: snapshot.sourceRevision, sourceTopology: snapshot.sourceTopology, sourceLength: snapshot.sourceLength,
    enzymeNames: snapshot.enzymes.map(enzyme => enzyme.name), enzymes: snapshot.enzymes,
    methylationContext: snapshot.methylationContext, fragments: snapshot.digest.fragments, warnings: snapshot.digest.warnings,
    gelImagePath: digestResultPaths(app, { ...snapshot, sourceName, enzymes }).gelPath, isPrivate: privacy.isPrivate,
  }));
}
export async function rasterizeDigestGelSvg(svg: string, width: number, height: number): Promise<ArrayBuffer> {
  const scale = 2;
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas rendering is not available.");
    const blob = await new Promise<Blob>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((png) => {
          if (png) resolve(png);
          else reject(new Error("canvas.toBlob returned null"));
        }, "image/png");
      };
      img.onerror = () => reject(new Error("Could not rasterize the gel image."));
      img.src = url;
    });
    return await blob.arrayBuffer();
  } finally {
    URL.revokeObjectURL(url);
  }
}
export async function prepareDigestResultGel(snapshot: DigestResultSaveSnapshot, privacy?: StandaloneExportPrivacy,
  rasterize = rasterizeDigestGelSvg): Promise<ArrayBuffer> {
  // Project raw labels before XML escaping or fitting can hide a private match.
  const label = (value: string) => privacy ? privacy.label(value) : value;
  const image = buildDigestGelExportSvg({ sourceName: label(snapshot.sourceName),
    enzymeNames: snapshot.enzymes.map((enzyme) => label(enzyme.name)), topology: snapshot.sourceTopology,
    sourceLength: snapshot.sourceLength, fragmentLengths: snapshot.digest.fragments.map((fragment) => fragment.length),
    methylationLabel: snapshot.digest.methylationLabel ? label(snapshot.digest.methylationLabel) : undefined,
    notices: [...(privacy?.notices ?? []), ...(snapshot.ladder ? [`${snapshot.ladder} ladder · ${snapshot.agarose ?? "1.0"}% agarose`] : [])] });
  let svg = image.svg;
  if (snapshot.ladder || snapshot.agarose) {
    const view = document.defaultView!;
    const parsed = new view.DOMParser().parseFromString(svg, "image/svg+xml");
    const root = parsed.documentElement as unknown as SVGSVGElement;
    const bands = root.querySelectorAll<SVGRectElement>(`rect[fill="${DIGEST_GEL_EXPORT_COLORS.ladderBand}"]`);
    const labels = Array.from(root.querySelectorAll("text")).filter((_, index) => image.textBoxes[index].role === "ladder-label");
    if (bands.length && labels.length) {
      bands.forEach(b => b.classList.add("molbio-digest-gel-ladder"));
      labels.forEach(l => l.classList.add("molbio-digest-gel-ladder-label"));
      const mapY = (y: number) => digestMigrationY(y, image.layout, snapshot.agarose);
      positionDigestBands(root, image.layout, Array.from(root.querySelectorAll<SVGRectElement>("rect[fill-opacity]")), mapY);
      replaceDigestLadder(root, bands[0], labels[0], image.layout, snapshot.ladder ?? "1 kb Plus", mapY);
      svg = new view.XMLSerializer().serializeToString(root);
    }
  }
  return rasterize(svg, image.width, image.height);
}

/** Capture the create result before a later save step can yield to another writer.
 * Binary callers keep an independent copy of the bytes supplied to the vault.
 */
export function captureDigestOutput(
  app: App, file: TFile, path: string, expected: string | ArrayBuffer, outputPathsLocked = false,
) {
  const size = file.stat?.size;
  const mtime = file.stat?.mtime;
  const remove = async () => {
    if (file.stat?.size !== size || file.stat?.mtime !== mtime) return false;
    return deleteUnchangedCreatedOutput(app, file, path, expected);
  };
  return {
    file,
    rollback: () => (outputPathsLocked ? remove() : withVaultPathLocks(app.vault, [vaultPathLockKey(path)], remove))
      .catch(() => false),
  };
}

/** New results never overwrite. A failed save can remove only its own unchanged files. */
export async function createDigestResult(app: App, snapshot: DigestResultSaveSnapshot, options: {
  by?: string;
  privacy?: StandaloneExportPrivacy;
  beforeWrite: () => Promise<{ isPrivate: boolean }>;
  paths?: { reportPath: string; gelPath: string };
  /** The bridge holds both non-reentrant output path locks through cleanup. */
  outputPathsLocked?: boolean;
  preparedGel?: ArrayBuffer;
  gel?: DigestReportArtifact;
  artifacts?: DigestReportArtifact[];
  afterCreate?: (file: TFile, gel: DigestReportArtifact) => Promise<void>;
}) {
  const privacy = options.privacy ?? await captureStandaloneExportPrivacy(app, [snapshot.sourceRevision.path]);
  // A digest receipt reviews the science; only the UI's inclusion decision permits private data.
  if (privacy.isPrivate && !options.privacy) throw new Error("This source is private; use Include private data in the digest export dialog before saving.");
  if (options.paths && Object.values(options.paths).some(path => privacy.matches(path))) throw new Error("Export privacy changed; preview the digest again before saving.");
  const png = options.gel ? undefined : options.preparedGel ?? await prepareDigestResultGel(snapshot, privacy);
  const paths = options.paths ?? digestResultPaths(app, { ...snapshot, sourceName: privacy.label(snapshot.sourceName),
    enzymes: snapshot.enzymes.map(enzyme => ({ ...enzyme, name: privacy.label(enzyme.name) })) });
  await options.beforeWrite();
  await ensureGeneratedOutputFolder(app, paths.reportPath.split("/").slice(0, -1).join("/"));
  if (!options.gel) await ensureGeneratedOutputFolder(app, paths.gelPath.split("/").slice(0, -1).join("/"));
  const metadata = await options.beforeWrite();
  let image: ReturnType<typeof captureDigestOutput> | undefined;
  let report: ReturnType<typeof captureDigestOutput> | undefined;
  const writeReport = async (content: string) => {
    const output = { path: paths.reportPath, content };
    const file = await writeWithPrivateOwnership(app, { privacy, file: output }, output);
    return captureDigestOutput(app, file, output.path, content, options.outputPathsLocked);
  };
  try {
    const gel = options.gel ?? {
      path: paths.gelPath, label: "Gel image (PNG)", kind: "image", mime: "image/png",
      sha256: sha256HexFromBytes(new Uint8Array(png!)),
    };
    await privacy.assertCurrent();
    let current = metadata;
    const createdAt = new Date().toISOString();
    const artifacts = [gel, ...(options.artifacts ?? []).filter((entry) => entry.path !== gel.path)];
    const reportNote = () => {
      const report = buildDigestExportReportNote({
        // Retain engine evidence (including substrate/methylation fields) when
        // the digest engine and report schema grow together.
        ...snapshot.digest,
        by: options.by,
        sourceName: privacy.label(snapshot.sourceName), sourceNotePath: snapshot.sourceRevision.path,
        sourceRevision: snapshot.sourceRevision, sourceTopology: snapshot.sourceTopology, sourceLength: snapshot.sourceLength,
        enzymeNames: snapshot.enzymes.map((enzyme) => enzyme.name), enzymes: snapshot.enzymes,
        methylationContext: snapshot.methylationContext, fragments: snapshot.digest.fragments, warnings: snapshot.digest.warnings,
        gelImagePath: gel.path, sessionArtifacts: artifacts, isPrivate: privacy.isPrivate || current.isPrivate || metadata.isPrivate, createdAt,
      });
      if (privacy.reportWouldBeOmitted(report)) throw new Error("This report would be left out. Use Save digest result and choose Save as private before saving.");
      return privacy.text(report, ">");
    };
    // Agent writers cannot answer a modal; refuse before creating any payload.
    let note = reportNote();
    // The full report owns private payloads before any binary can reach the vault.
    if (privacy.isPrivate) {
      report = await writeReport(note);
      privacy.recordWritten(paths.reportPath, note);
    }
    await privacy.assertCurrent();
    if (!options.gel) {
      const expected = png!.slice(0);
      const file = await writeWithPrivateOwnership(app,
        { privacy, file: privacy.isPrivate ? { path: paths.reportPath, content: note } : undefined },
        { path: gel.path, content: png! }, { reuseExisting: true });
      image = captureDigestOutput(app, file, gel.path, expected, options.outputPathsLocked);
    }
    // Binary writes may yield to an external source edit.
    current = await options.beforeWrite();
    await privacy.assertCurrent();
    if (!report) {
      note = reportNote();
      report = await writeReport(note);
      privacy.recordWritten(paths.reportPath, note);
    }
    await options.afterCreate?.(report.file, gel);
    return { path: paths.reportPath, isPrivate: privacy.isPrivate || current.isPrivate || metadata.isPrivate, created: true, gel, note, artifacts, createdAt };
  } catch (error) {
    // Keep ownership if a later payload or post-save step fails (as for MSA).
    if (privacy.isPrivate && report) throw error;
    const surviving: string[] = [];
    if (report && !await report.rollback()) surviving.push(report.file.path);
    // A retained report still links to its image.
    if (image && (surviving.length || !await image.rollback())) surviving.push(image.file.path);
    if (surviving.length) throw Object.assign(new CreatedOutputPartialCommitError(surviving), { cause: error });
    throw error;
  }
}
