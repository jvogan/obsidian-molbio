import { writeWithPrivateOwnership, captureStandaloneExportPrivacy, prepareStandaloneReportSave } from "../standalone-export-privacy";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
import { App, TFile, TFolder } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote, type OperationReportInput, type OperationReportMetric } from "../plasmid/operation-report";
import { configuredReportFolder, generatedOutputName } from "../vault-names";
import { formatError, notify } from "../util/notify";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { renderModalFooter } from "./modal-footer-actions";
import type { Modal } from "obsidian";

function exportReceiptLink(app: App, path: string, doc: Document, beforeOpen?: () => void): HTMLAnchorElement {
  const link = doc.createElement("a");
  link.textContent = path;
  link.href = "#";
  link.addEventListener("click", (event) => {
    event.preventDefault();
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    beforeOpen?.();
    void openReceiptFile(app, file).catch((error) => notify.error("Open exported file", error));
  });
  return link;
}

/** The failure notice links a saved private-export report; `close` dismisses the export dialog before that report opens. */
export function notifyExportFailure(modal: Modal, action: string, error: unknown, privateReportPath?: string, close?: () => void): void {
  if (!privateReportPath) {
    notify.error(action, error);
    return;
  }
  const { app, contentEl } = modal;
  const doc = contentEl.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const reason = formatError(error);
  const trimmed = reason.length > 220 ? reason.slice(0, 217) + "..." : reason;
  fragment.append(`${action} failed: ${trimmed}`, doc.createElement("br"), "Private export report saved to ",
    exportReceiptLink(app, privateReportPath, doc, close), ".");
  notify.actionable(fragment);
}

/** Keep the saved paths visible in the dialog until the user closes it or opens a result. */
export function renderExportReportReceipt(
  modal: Modal, artifactPath: string, reportPath: string | null, close: () => void,
  detail?: string, privateReportPath?: string,
): void {
  const { contentEl, app } = modal;
  const doc = contentEl.ownerDocument;
  contentEl.empty();
  const artifact = exportReceiptLink(app, artifactPath, doc, close);
  contentEl.createEl("p").append("Exported to ", artifact, ".");
  if (detail) contentEl.createEl("p", { text: detail });
  const report = reportPath && exportReceiptLink(app, reportPath, doc, close);
  if (report) contentEl.createEl("p").append("Report note: ", report, ".");
  if (privateReportPath) contentEl.createEl("p").append("Private export report: ", exportReceiptLink(app, privateReportPath, doc, close), ".");
  renderModalFooter(contentEl, modal, {});
  (report || artifact).focus();
}

/** Show the extra note created with an export and make it directly reachable. */
export function notifyExportReport(
  app: App, artifactPath: string, reportPath: string | null, openArtifact = false, detail?: string, privateReportPath?: string,
): void {
  const fragment = document.createDocumentFragment();
  const addLink = (path: string) => fragment.append(exportReceiptLink(app, path, document));
  fragment.append("Exported to ");
  if (openArtifact) addLink(artifactPath);
  else fragment.append(artifactPath);
  if (reportPath) {
    fragment.append(". Notebook report: ");
    addLink(reportPath);
  }
  if (privateReportPath) {
    fragment.append(". Private export report: ");
    addLink(privateReportPath);
  }
  fragment.append(".");
  if (detail) fragment.append(" " + detail);
  notify.actionable(fragment);
}

export interface ExportContinuityReportOptions {
  app: App;
  sourceFile: TFile;
  plasmid: Plasmid;
  operationName: string;
  exportLabel: string;
  artifactPath: string;
  artifactKind: string;
  status?: OperationReportInput["status"];
  summary?: string;
  warnings?: string[];
  outputs?: OperationReportMetric[];
}

export async function createExportContinuityReport(
  opts: ExportContinuityReportOptions,
): Promise<string> {
  // Trim required strings so an accidental empty
  // exportLabel or operationName surfaces immediately instead of producing
  // ghost report titles like "Export - pUC19 - " that are impossible to
  // search for in Notebook Home.
  const operationName = opts.operationName.trim();
  const exportLabel = opts.exportLabel.trim();
  const artifactPath = opts.artifactPath.trim();
  if (!operationName) {
    throw new Error("createExportContinuityReport: operationName is required.");
  }
  if (!exportLabel) {
    throw new Error(`createExportContinuityReport(${operationName}): exportLabel is required.`);
  }
  if (!artifactPath) {
    throw new Error(`createExportContinuityReport(${operationName}): artifactPath is required.`);
  }
  let privacy = await captureStandaloneExportPrivacy(opts.app, [opts.sourceFile.path]);
  const folder = configuredReportFolder(opts.app);
  const naming = generatedOutputName(opts.app, `Export - ${privacy.name(opts.plasmid.name)} - ${exportLabel}`, {
    folder,
    fallback: "molbio-export",
  });
  const reportPath = naming.filePath;
  const frontmatter = sourceFrontmatter(opts);
  // Compute the sha256 of the artifact we just wrote. Reads the file via the
  // vault adapter so we don't depend on the caller passing bytes around.
  // Empty string on failure — the report still gets written; the missing
  // hash surfaces in the report's Artifacts table for follow-up.
  const artifactSha256 = await computeArtifactSha256FromPath(opts.app, artifactPath);
  let note = buildOperationReportNote({
    operationName,
    isPrivate: privacy.isPrivate,
    status: opts.status ?? "succeeded",
    title: `${exportLabel} export - ${opts.plasmid.name}`,
    summary: opts.summary ?? `Exported ${opts.plasmid.name} as ${exportLabel} to ${artifactPath}.`,
    source: MOLBIO_REPORT_SOURCES.export,
    by: "user",
    subject: {
      name: opts.plasmid.name,
      type: "plasmid",
      id: frontmatter["source_plasmid_id"],
      path: opts.sourceFile.path,
    },
    outputs: [
      { label: "Export type", value: exportLabel },
      { label: "Output path", value: artifactPath },
      { label: "Output status", value: opts.status ?? "succeeded" },
      ...(opts.outputs ?? []),
    ],
    artifacts: [
      {
        label: exportLabel,
        kind: opts.artifactKind,
        private: privacy.isPrivate,
        path: artifactPath,
        sha256: artifactSha256,
        description: `Exported from ${opts.sourceFile.path}`,
      },
    ],
    warnings: opts.warnings ?? [],
    review: {
      outputLength: opts.plasmid.length,
      featureCarryover: `${opts.plasmid.features.length} feature${opts.plasmid.features.length === 1 ? "" : "s"}`,
      provenance: "user",
      changedFiles: [artifactPath, reportPath],
      nextActions: [
        "Open the exported artifact to verify the output.",
        "Return to Notebook to review provenance or continue the next workflow.",
      ],
    },
    frontmatter: {
      "molbio-operation": operationName,
      "molbio-parent-notes": [opts.sourceFile.path],
      "molbio-export-kind": opts.artifactKind,
      "molbio-export-label": exportLabel,
      "molbio-export-path": artifactPath,
      "molbio-node-role": "import-export",
      "molbio-node-state": "ready",
      "molbio-output-display-name": naming.displayName,
      "molbio-output-full-name": naming.provenanceName,
      "molbio-output-file-stem": naming.fileStem,
      ...frontmatter,
    },
  });
  privacy = await prepareStandaloneReportSave(opts.app, privacy, note,
    `The automatic ${exportLabel} export report "${reportPath}"`);
  if (privacy.isPrivate) note = mutateSourceFrontmatter(note, frontmatter => { frontmatter.private = true; });
  try {
    await ensureFolder(opts.app, folder);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`createExportContinuityReport(${operationName}): could not prepare reports folder — ${msg}`);
  }
  try {
    await ensureParentFolder(opts.app, reportPath);
    const content = privacy.isPrivate ? note : privacy.text(note, ">");
    const file = { path: reportPath, content };
    await writeWithPrivateOwnership(opts.app, { privacy, file }, file);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`createExportContinuityReport(${operationName}): could not write report at "${reportPath}" — ${msg}`);
  }
  return reportPath;
}

function sourceFrontmatter(opts: ExportContinuityReportOptions): Record<string, string> {
  const fm = opts.app.metadataCache.getFileCache(opts.sourceFile)?.frontmatter as Record<string, unknown> | undefined;
  const out: Record<string, string> = {};
  const sourceId = asString(fm?.["molbio_id"]);
  if (sourceId) out["source_plasmid_id"] = sourceId;
  return out;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

async function ensureFolder(app: App, folder: string): Promise<void> {
  let path = "";
  for (const segment of folder.split("/").filter(Boolean)) {
    path = path ? `${path}/${segment}` : segment;
    const existing = app.vault.getAbstractFileByPath(path);
    if (!existing) {
      try {
        await app.vault.createFolder(path);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Cannot create report folder "${path}": ${msg}`);
      }
      continue;
    }
    if (!(existing instanceof TFolder)) {
      throw new Error(`Cannot create report folder because "${path}" is not a folder.`);
    }
  }
}

async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parts = filePath.slice(0, slash).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    await ensureFolder(app, current);
  }
}

/**
 * Compute the SHA-256 (lowercase hex) of an exported artifact at a vault
 * path. Returns "" on failure so report generation never blocks on hashing.
 *
 * Uses `crypto.subtle.digest` (Web Crypto, available in Obsidian's Electron
 * renderer + workers). Reads bytes via `adapter.readBinary` so binary outputs
 * (PNG, GenBank stored as bytes, etc.) get a faithful hash.
 *
 * Hex encoding matches the format used by `git` and
 * `shasum -a 256`, so a copy/paste from the
 * artifacts table round-trips with no munging.
 */
export async function computeArtifactSha256FromPath(app: App, path: string): Promise<string> {
  try {
    const buf = await app.vault.adapter.readBinary(path);
    return await computeArtifactSha256(buf);
  } catch (err) {
    console.warn(`MolBio: sha256 for "${path}" skipped`, err);
    return "";
  }
}

/**
 * Compute SHA-256 (lowercase hex) of an in-memory buffer or string. String
 * inputs are UTF-8 encoded first.
 */
export async function computeArtifactSha256(
  input: ArrayBuffer | Uint8Array | string,
): Promise<string> {
  const bytes: ArrayBuffer = typeof input === "string"
    ? new TextEncoder().encode(input).buffer as ArrayBuffer
    : input instanceof Uint8Array
      ? input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer
      : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}
