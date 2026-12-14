/**
 * Safe, typed failures and user-facing copy for notebook export refreshes.
 *
 * Export diagnostics may originate at a vault boundary. Keep absolute paths,
 * traversal inputs, control characters, and raw exception messages out of
 * persistent modal copy while retaining enough information to repair a
 * duplicate research identity.
 */

import { portableIdentityKey, portableSourcePathReason } from "./portable-path";

export const GENERIC_EXPORT_REFRESH_FAILURE = "Preview failed. Select Refresh.";
export const GENERIC_EXPORT_WRITE_FAILURE =
  "The export package could not be written safely. Refresh the preview and try again.";

export const DUPLICATE_RESEARCH_ID_GUIDANCE =
  "Open both notes, choose the canonical note, assign a fresh molbio_id to the non-canonical duplicate, then refresh the preview.";

/** A planner failure that can be rendered without exposing a raw exception. */
export class NotebookExportDuplicateResearchObjectIdError extends Error {
  readonly code = "duplicate-research-object-id" as const;
  /** The normalized identity key used by the export planner. */
  readonly id: string;
  readonly normalizedId: string;
  /** Sanitized vault-relative display paths; unsafe inputs are redacted. */
  readonly paths: readonly string[];

  constructor(id: string, paths: readonly string[]) {
    const normalizedId = portableIdentityKey(id);
    const safePaths = paths.map(safeExportDiagnosticPath);
    super(
      `Notebook export duplicate research-object ID "${normalizedId}": `
      // Preserve the planner's established plain-path error shape for
      // callers that classify the exception text. The persistent modal copy
      // still quotes paths through describeExportRefreshFailure().
      + `${safePaths.join(" and ")}.`,
    );
    this.name = "NotebookExportDuplicateResearchObjectIdError";
    this.id = normalizedId;
    this.normalizedId = normalizedId;
    this.paths = safePaths;
  }
}

export interface ExportRefreshFailureCopy {
  statusMessage: string;
  disabledReason: string;
  previewMessage: string;
}

/** Convert a refresh failure into copy safe for a persistent modal surface. */
export function describeExportRefreshFailure(error: unknown): ExportRefreshFailureCopy {
  if (error instanceof NotebookExportDuplicateResearchObjectIdError) {
    const paths = formatDuplicatePaths(error.paths);
    // The status line says what blocks the export; the preview below it
    // says how to fix it. Neither repeats the other.
    return {
      statusMessage: `Export blocked: duplicate research identity "${error.normalizedId}" appears in ${paths}.`,
      disabledReason: `Resolve duplicate research identity "${error.normalizedId}" in ${paths} before writing.`,
      previewMessage: DUPLICATE_RESEARCH_ID_GUIDANCE,
    };
  }

  return {
    statusMessage: GENERIC_EXPORT_REFRESH_FAILURE,
    disabledReason: "The export snapshot could not be captured safely.",
    previewMessage: "",
  };
}

/** Keep diagnostics vault-relative without normalizing unsafe paths into safe-looking ones. */
export function safeExportDiagnosticPath(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().replace(/\\/g, "/") : "";
  if (!raw || portableSourcePathReason(raw)) return "[vault path omitted]";
  const normalized = raw.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (!normalized || normalized.split("/").some((segment) => segment === "..")) {
    return "[vault path omitted]";
  }
  return normalized;
}

function formatDuplicatePaths(paths: readonly string[]): string {
  const safePaths = paths.length > 0 ? paths : ["[vault paths omitted]"];
  return safePaths.map((path) => `"${path}"`).join(" and ");
}
