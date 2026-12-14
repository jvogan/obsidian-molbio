/**
 * Pure root-selection policy for the export modal.
 *
 * A currently active research note is an explicit user choice. If that note
 * is excluded by the current privacy policy, silently substituting another
 * note would make the preview describe a different export than the one the
 * user opened. Keep this decision independent of Obsidian so it can be
 * regression-tested without a live vault.
 */

// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isAgentLedgerPath } from "./agent-write-ledger.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { legacyGeneratedFolder, molbioFolder } from "./molbio-folders.ts";
import { decodeCredentialUrlText } from "../addons/gbrain/src/artifact-url-privacy.mjs";

export interface ExportRootCandidate {
  path: string;
  private: boolean;
}

const LEGACY_EXPORT_IDENTITY = portableIdentityKey(legacyGeneratedFolder("Exports"));
const EXPORT_IDENTITY = molbioFolder("Exports").split("/").map(portableIdentityKey).join("/");

/** Plasmid and derived PCR notes can root packages as research materials. */
export function isExportablePlasmidFrontmatter(fm: Record<string, unknown> | undefined): boolean {
  const kind = fm?.["molbio-kind"];
  const type = fm?.type;
  return typeof kind === "string" && kind.toLowerCase() === "plasmid"
    || typeof type === "string" && type.toLowerCase() === "plasmid";
}

/**
 * How many leading segments name the managed export folder, compared
 * portably and caselessly: 1 for "MolBio Exports" from earlier versions,
 * 2 for "MolBio/Exports", 0 for neither. Never bare "MolBio", which holds
 * the agent ledger and provenance.
 */
function managedExportRootLength(segments: readonly string[]): number {
  const [first, second] = segments.map(portableIdentityKey);
  return first === LEGACY_EXPORT_IDENTITY ? 1 : `${first}/${second}` === EXPORT_IDENTITY ? 2 : 0;
}

/** Return true for the plugin's portable, case-insensitive managed subtree. */
export function isManagedExportPath(path: string): boolean {
  if (typeof path !== "string") return false;
  // Percent escapes can be literal filename characters or part of a reference.
  const raw = path.trim().replace(/\\/g, "/");
  return managedExportRootLength(portablePathSegments(raw)) > 0
    || (raw.includes("%") && managedExportRootLength(portablePathSegments(decodeCredentialUrlText(raw))) > 0);
}

/**
 * A figure a MolBio action saved loose in the managed folder, such as a
 * digest gel. A note that embeds it can share it under the usual file checks.
 * Package members and other exports sit in subfolders and stay excluded.
 */
export function isShareableManagedExportFigure(path: string): boolean {
  if (typeof path !== "string") return false;
  const segments = portablePathSegments(decodeCredentialUrlText(path.trim().replace(/\\/g, "/")));
  const rootLength = managedExportRootLength(segments);
  return rootLength > 0 && segments.length === rootLength + 1
    && /\.(?:png|jpe?g|gif|webp)$/i.test(path.trim());
}

/**
 * Select the durable activity anchor for a modal export.
 *
 * Generated package members are immutable evidence after materialization and
 * self-verification.  Activity logging updates its target's compact
 * frontmatter index, so the anchor must remain the original Markdown source
 * note, never a copied package member (especially ro-crate-metadata.json).
 * Return null for malformed, non-Markdown, or managed-export paths so a stale
 * preview cannot turn a package payload into a provenance target.
 */
export function resolveExportActivityAnchorPath(
  rootPath: string | undefined,
  packageFolder?: string,
): string | null {
  const root = typeof rootPath === "string"
    ? rootPath.trim().replace(/\\/g, "/")
    : "";
  if (
    !root
    || root.startsWith("/")
    || /^[A-Za-z]:\//.test(root)
    || /[\u0000-\u001F\u007F]/.test(root)
    || root.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    || !/\.md$/i.test(root)
    || isManagedExportPath(root)
    || isAgentLedgerPath(root, "ledger")
  ) return null;

  const packageRoot = typeof packageFolder === "string"
    ? packageFolder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";
  if (
    packageRoot
    && (
      root === packageRoot
      || root.startsWith(`${packageRoot}/`)
    )
  ) {
    return null;
  }
  return root;
}

function portablePathSegments(path: string): string[] {
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") {
      segments.pop();
      continue;
    }
    const withoutPortableTrailingPunctuation = trimmed.replace(/[. ]+$/g, "");
    if (!withoutPortableTrailingPunctuation) continue;
    segments.push(withoutPortableTrailingPunctuation);
  }
  return segments;
}

function portableIdentityKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._~-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}
export type ExportRootResolution =
  | { state: "selected"; path: string; active: boolean }
  | { state: "none"; reason: "no-exportable-notes" | "select-research-note" }
  | { state: "excluded"; reason: "active-root-private"; path: string };

export function resolveExportRootPath(
  notes: readonly ExportRootCandidate[],
  activePath: string | undefined,
  includePrivate: boolean,
): ExportRootResolution {
  const candidates = Array.isArray(notes)
    ? notes.filter((note): note is ExportRootCandidate => (
      Boolean(note)
      && typeof note.path === "string"
      && note.path.trim().length > 0
      && typeof note.private === "boolean"
    ))
    : [];
  const active = typeof activePath === "string" && activePath.trim().length > 0
    ? candidates.find((note) => note.path === activePath)
    : undefined;

  if (active && active.private && !includePrivate) {
    return { state: "excluded", reason: "active-root-private", path: active.path };
  }

  const exportable = includePrivate ? candidates : candidates.filter((note) => !note.private);
  if (exportable.length === 0) return { state: "none", reason: "no-exportable-notes" };
  if (!active) return { state: "none", reason: "select-research-note" };
  return { state: "selected", path: active.path, active: true };
}
