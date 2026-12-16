import { PrivateTraceDigests, PRIVATE_TRACE_COPY_OMISSION } from "./private-trace-digests";
/**
 * notebook-export-package.ts - Pure materialization plan for notebook export packages.
 *
 * When `pandocFriendly` is enabled the plan additionally emits:
 *   - `references.json` (CSL JSON sidecar collected from `[@key]` citations)
 *   - `pandoc.yaml` (a Pandoc defaults file pointing at the sidecar)
 *   - `complete-project.md` (one document built only from emitted note copies)
 *   - Post-processed copies of every research-object / operation-report note
 *     so Pandoc can render wiki-link references, Pandoc-style citations,
 *     and skip Obsidian-only syntax (block IDs, %%comments%%).
 *
 * The flag is opt-in. Both modes remove links to notes left in the vault;
 * otherwise the default preserves captured bytes and ignores `noteContents`.
 */

import type { NotebookExportManifestEntry, NotebookExportNoteFact, NotebookExportPlan, NotebookExportPlanFailure, NotebookExportPlanWarning } from "./notebook-export-plan";
import { assertPortableManifestIdentityCollisions, uniqueNotebookExportWarnings } from "./notebook-export-plan";
import { portableIdentityKey, portableSourcePathReason, sanitizePortablePathSegment } from "./portable-path";
import { sha256HexFromBytes } from "./notebook-checksum";
import { inspectAuthoritativeArtifactBytes } from "./notebook-artifact-inbox";
import { sanitizeAbifForTransfer } from "./plasmid/ab1-attest";
import { buildDigestGelExportSvg, digestGelExportPdf } from "./plasmid/digest-gel-export";
import { codeUnitOrder, createNotebookExportLinkpathResolver } from "./notebook-export-link-resolution";
import { omitNotebookExportActivity } from "./notebook-export-linked-artifacts";
import { readCloningNoteMetadata, writeCloningNoteMetadata } from "./cloning-note-metadata";
import { portableSavedDigestFragmentRecord, type SavedDigestFragmentRecord } from "./plasmid/digest-handoff";
import {
  assertNotebookExportProjectedPayloadsPublic,
  NotebookExportPrivacyError,
  assertNotebookExportNotAgentLedger,
  matchesPrivateReference,
  isNotebookExportMarkdownArtifact,
  structuredMarkdownAttachmentReason,
  projectPublicNotebookExportMarkdownArtifact,
  projectPublicNotebookExportNote,
  projectNotebookExportCredentialUrls,
  projectNotebookExportPrivacyText,
  findNotebookExportAbifPrivacyOccurrences,
  findNotebookExportPlainTextOccurrences,
  PRIVATE_TRACE_OMISSION,
  notebookExportPrivacyDecisionKey,
  parseInlineMarkdownDestination,
  snapshotNotebookExportPrivateReferences,
  type NotebookExportLinkpathResolver,
  type NotebookExportPrivacyDecision,
  type NotebookExportPrivateReference,
} from "./notebook-export-privacy";
import { decodeCredentialUrlText, redactCredentialUrls, redactCredentialUrlValue } from "../addons/gbrain/src/artifact-url-privacy.mjs";
import { decodedPrivacyText } from "../addons/gbrain/src/markdown-plain-text.mjs";
import { isAgentLedgerPath } from "./agent-write-ledger";
import { isManagedExportPath, isShareableManagedExportFigure } from "./notebook-export-root";
import { mutateSourceFrontmatter, parseSourceFrontmatter } from "./util/source-frontmatter";
import { isResearchFrontmatterPrivate, researchCitationFromCapturedFrontmatter } from "./notebook-research";
import { rewriteOutsideFencedBlocks, dropPandocKeyValueAttributes, pandocControlText, pandocMathFilterLua, pandocOrdinalText, sanitizePandocCopyAlone, sanitizePandocMath, sanitizePandocNoteCopy } from "./notebook-export-math";
import { filterPandocMetadata, isSafePandocAttachmentPath, isSafePandocBibliography, isSafePandocDocumentClass, neutralizePandocBodyMetadata, safePandocWriter, sanitizePandocPlacementAttributes } from "./notebook-export-pandoc-safety";

const MANIFEST_COLUMNS = ["kind", "source_path", "package_path", "name", "checksum", "source_checksum", "revision", "privacy_review", "genbank_status"];

export interface NotebookExportPackageOptions {
  packageFolder?: string;
  manifestName?: string;
  /** Emit a Pandoc + CSL JSON passthrough alongside the standard package. */
  pandocFriendly?: boolean;
  /**
   * Optional citation register used to seed CSL JSON entries with real
   * metadata (e.g. titles, authors). Keys are matched case-insensitively
   * against the `[@key]` tokens collected from note bodies.
   */
  cslLibrary?: Record<string, CslJsonEntry>;
  /** Optional defaults appended to the Pandoc defaults file. */
  pandocDefaults?: PandocDefaults;
  /**
   * Map of note path → markdown body. Used by the Pandoc post-processor and
   * by the citation scanner. `pandocFriendly: false` ignores this map.
   */
  noteContents?: Record<string, string>;
  /** Explicit opt-in for unredacted fallback note bodies. Defaults to public. */
  includePrivate?: boolean;
  knownPrivateReferences?: readonly NotebookExportPrivateReference[];
  resolveLinkpath?: NotebookExportLinkpathResolver;
  /** Exact user choices for ambiguous matches, written into the package manifest. */
  privacyDecisions?: readonly NotebookExportPrivacyDecision[];
}

export interface NotebookExportPackageEntry {
  genBankStatus?: "no sequence stored" | "stale cloning product";
  kind: "metadata" | "manifest" | "readme" | "research-object" | "operation-report" | "artifact" | "csl-references" | "pandoc-defaults" | "pandoc-filter";
  name: string;
  packagePath: string;
  /** Real vault path: the writer reads, locks and revision-checks this file. */
  sourcePath?: string;
  /**
   * Source path after Include/Withhold projection. The package path, the
   * manifest `source_path` cell and RO-Crate bindings use it instead of
   * `sourcePath`, so a withheld file-name match is never written.
   */
  emittedSourcePath?: string;
  content?: string;
  /** Captured source bytes used for exact materialization when available. */
  bytes?: ArrayBuffer | Uint8Array;
  /** Backwards-compatible source checksum supplied by the export plan. */
  checksum?: string;
  mimeType?: string;
  /** SHA-256 of the captured source bytes before any Pandoc transformation. */
  sourceChecksum?: string;
  /** SHA-256 of the exact bytes written to `packagePath`. */
  packageChecksum?: string;
  /** Alias for packageChecksum used by callers that prefer emitted wording. */
  emittedChecksum?: string;
  /** Strong source revision captured at snapshot time. */
  revision?: string;
  /** Authoritative note revision used to generate this package artifact. */
  generatedFrom?: { path: string; revision: string };
}

export interface NotebookExportPackagePlan {
  packageFolder: string;
  metadataPath: string;
  manifestPath: string;
  /** Readable entry document for a recipient without MolBio installed. */
  entryPath: string;
  manifestTsv: string;
  entries: NotebookExportPackageEntry[];
  noteCopies: NotebookExportPackageEntry[];
  operationReportCopies: NotebookExportPackageEntry[];
  artifactCopies: NotebookExportPackageEntry[];
  /** Preview-only source keys represented by regenerated figures; never emitted. */
  includedFigureSources?: ReadonlySet<string>;
  warnings: NotebookExportPlanWarning[];
  pandocFriendly?: boolean;
  cslReferencesPath?: string;
  pandocDefaultsPath?: string;
  /** Complete-project render input, separate from the recipient navigation. */
  documentInputPath?: string;
  citationKeys?: string[];
  /** SHA-256 of the exact manifest bytes (the manifest row itself is omitted
   * to avoid a self-referential checksum). */
  manifestChecksum?: string;
}

export interface NotebookExportMaterializedFile {
  packagePath: string;
  bytes: ArrayBuffer | Uint8Array;
}

export interface NotebookExportPackageVerification {
  ok: boolean;
  errors: string[];
  checkedEntries: number;
  checkedManifestRows: number;
  checkedRoCratePaths: number;
}

export class NotebookExportPlanError extends Error {
  readonly failure: NotebookExportPlanFailure;

  constructor(failure: NotebookExportPlanFailure) {
    super(failure.message);
    this.name = "NotebookExportPlanError";
    this.failure = failure;
  }
}

export interface CslJsonEntry {
  id: string;
  type: string;
  title?: string;
  author?: { family?: string; given?: string; literal?: string }[];
  issued?: { "date-parts"?: (string | number)[][]; literal?: string };
  DOI?: string;
  URL?: string;
  [key: string]: unknown;
}

export interface PandocDefaults {
  from?: string;
  to?: string;
  citeproc?: boolean;
  bibliography?: string | string[];
  metadata?: Record<string, unknown>;
  variables?: Record<string, unknown>;
  [key: string]: unknown;
}

const CITATION_GROUP_PATTERN = /(?<![\w@\\])\[((?:[-+]?@[\w][\w:.\-/]*)(?:\s*[;,]\s*[-+]?@[\w][\w:.\-/]*)*)\]/g;
const CITATION_KEY_PATTERN = /@([\w][\w:.\-/]*)/g;
const MAX_PACKAGE_SEGMENT_LENGTH = 180;
const MAX_PACKAGE_PATH_LENGTH = 240;
/**
 * Defaults-file keys that are safe for the generated package contract. In
 * particular, do not pass through arbitrary Pandoc filter/template/include
 * keys supplied by a caller: those can execute code or read files outside the
 * package when a defaults file is opened by a downstream renderer.
 */
const SAFE_PANDOC_DEFAULT_KEYS = new Set([
  "from",
  "to",
  "citeproc",
  "bibliography",
  "metadata",
  "variables",
  "standalone",
  "number-sections",
  "toc",
  "table-of-contents",
  "section-divs",
  "reference-links",
  "link-citations",
  "html-math-method",
  "highlight-style",
  "shift-heading-level-by",
]);
const SAFE_PANDOC_HIGHLIGHT_STYLES = new Set([
  "pygments",
  "kate",
  "monochrome",
  "tango",
  "espresso",
  "zenburn",
  "haddock",
  "breezedark",
  "breeze",
]);
const SAFE_PANDOC_MATH_METHODS = new Set(["plain", "gladtex", "mathml"]);
const SAFE_PANDOC_VARIABLES = new Set(["fontsize", "papersize", "geometry", "linestretch", "mainfont", "documentclass", "classoption"]);
const SAFE_PANDOC_HEADER_PACKAGES = new Set(["amsmath", "amssymb", "siunitx", "booktabs", "mhchem", "microtype", "setspace", "xcolor"]);
// Dollar math is enabled only after the final document passes the math filter.
// Pandoc 3.12.1 rejects tex_math_gfm for markdown, so the fixed reader never
// names it; a sender's +tex_math_gfm goes with the rest of their reader.
const UNSAFE_PANDOC_READER_EXTENSIONS = ["raw_html", "raw_tex", "raw_attribute", "tex_math_dollars", "tex_math_single_backslash", "tex_math_double_backslash", "latex_macros"];
const DEFAULT_PANDOC_READER = "markdown+citations";
// The math filter follows this one reader. Another Markdown variant or
// extension switch reads escapes, HTML blocks, fences, URIs or math fences
// differently. Nested blocks (including block quotes) use Pandoc's metadata
// parser too, so the filtered defaults are the only source of metadata.
const SAFE_PANDOC_READER = DEFAULT_PANDOC_READER + UNSAFE_PANDOC_READER_EXTENSIONS.map(extension => `-${extension}`).join("") + "-yaml_metadata_block";
// Simple, multiline and grid tables cut each row at column positions and
// parse every cell alone, which the line scanner cannot follow; pipe tables
// skip code and math when they split a row.
const MATH_PANDOC_READER = SAFE_PANDOC_READER.replace("-tex_math_dollars", "+tex_math_dollars")
  + "+fenced_code_blocks+backtick_code_blocks-simple_tables-multiline_tables-grid_tables";
type PandocNoteIndex = Set<string> | Map<string, string>;
interface PandocFriendlyMarkdownOptions {
  noteIndex?: PandocNoteIndex;
  /** Package export normalizes images after YAML decoding. */
  deferImages?: boolean;
  /** Package-relative path of the note currently being rewritten. */
  currentPath?: string;
  /** Called with the note's name for each note embed that became a link. */
  onNoteEmbed?: (name: string) => void;
}

export function buildNotebookExportPackagePlan(
  plan: NotebookExportPlan,
  options: NotebookExportPackageOptions = {},
): NotebookExportPackagePlan {
  if (plan.failure) throw new NotebookExportPlanError(plan.failure);
  const publishedNotePaths = plan.manifestEntries.filter(entry => entry.kind === "research-object" || entry.kind === "operation-report")
    .flatMap(entry => entry.sourcePath ? [entry.sourcePath] : []);
  // Callers may construct a plan directly rather than through
  // buildNotebookExportPlan. Preserve the same identity invariant at the
  // package boundary so a hand-authored plan cannot silently overwrite a
  // manifest record after portable normalization.
  assertPortableManifestIdentityCollisions(plan.manifestEntries);
  for (const entry of plan.manifestEntries) {
    if (entry.sourcePath) assertNotebookExportNotAgentLedger(entry.sourcePath);
    if (entry.sourcePath && isManagedExportPath(entry.sourcePath)
      && !(entry.kind === "artifact" && isShareableManagedExportFigure(entry.sourcePath))) {
      const noun = entry.kind === "artifact" ? "artifact" : "source";
      throw new Error(`Managed export ${noun} cannot be included in another export: ${entry.sourcePath}`);
    }
    if (!entry.sourcePath) continue;
    const sourceReason = entry.sourcePath.trim()
      ? portableSourcePathReason(entry.sourcePath)
      : "empty path";
    if (sourceReason) {
      const noun = entry.kind === "artifact" ? "artifact" : "note";
      throw new Error(`Unsafe ${noun} source path in export package: ${sourceReason}`);
    }
    if (entry.checksum !== undefined && !isSha256(entry.checksum)) {
      const noun = entry.kind === "artifact" ? "Artifact" : "Research note";
      throw new Error(`${noun} source checksum is not a valid SHA-256: ${entry.sourcePath}`);
    }
    if (entry.revision !== undefined && !isStrongSha256Revision(entry.revision)) {
      const noun = entry.kind === "artifact" ? "Artifact" : "Research note";
      throw new Error(`${noun} source revision is not a valid SHA-256 revision: ${entry.sourcePath}`);
    }
  }
  // Titles are logical text. Redact before any path transform can erase URL
  // delimiters, including values already normalized in the plan's JSON-LD.
  plan = credentialSafePackagePlan(plan, options.packageFolder);
  const packageFolder = sanitizePackageFolder(options.packageFolder || safePackageFolderName(plan.root.title));
  const usedPaths = new Set<string>();
  const metadataPath = uniquifyPath(
    packagePath(packageFolder, plan.roCrateMetadataPath || "ro-crate-metadata.json"),
    usedPaths,
  );
  const manifestPath = uniquifyPath(
    packagePath(packageFolder, options.manifestName || "manifest.tsv"),
    usedPaths,
  );

  const noteContents = options.noteContents ?? {};
  const pandocFriendly = options.pandocFriendly === true;

  // The generated guide is the recipient's start file, so it keeps README.md.
  // A note copy that wants that name takes a suffix, and links to it follow.
  const entryPath = uniquifyPath(packagePath(packageFolder, "README.md"), usedPaths);
  const displacedNotes: DisplacedCopy[] = [];
  const noteCopies = packageCopies(plan.manifestEntries, "research-object", packageFolder, usedPaths, displacedNotes);
  const operationReportCopies = packageCopies(plan.manifestEntries, "operation-report", packageFolder, usedPaths, displacedNotes);
  const publishedCopyPaths = [...publishedNotePaths, ...[...noteCopies, ...operationReportCopies]
    .flatMap(copy => [copy.packagePath, packageRelativeCopyPath(copy.packagePath, packageFolder)])];
  const resolvePublishedCopy = createNotebookExportLinkpathResolver(publishedCopyPaths);
  const resolveVaultLinkpath = options.resolveLinkpath;
  options = { ...options, knownPrivateReferences: snapshotNotebookExportPrivateReferences(
    options.knownPrivateReferences ?? [], publishedCopyPaths,
    (target, sourcePath) => resolveVaultLinkpath?.(target, sourcePath) ?? resolvePublishedCopy(target, sourcePath),
  ) };
  // Reserve every other generated recipient file before attachments can
  // claim its path or shadow the render command.
  const pandocPaths = pandocFriendly ? {
    cslPath: uniquifyPath(packagePath(packageFolder, "references.json"), usedPaths),
    pandocPath: uniquifyPath(packagePath(packageFolder, "pandoc.yaml"), usedPaths),
    documentPath: uniquifyPath(packagePath(packageFolder, "complete-project.md"), usedPaths),
    filterPath: uniquifyPath(packagePath(packageFolder, "math-filter.lua"), usedPaths),
  } : undefined;
  const packageWarnings = uniqueNotebookExportWarnings(plan.warnings);
  const artifactCopies = sanitizePublicMarkdownArtifactCopies(
    packageCopies(plan.manifestEntries, "artifact", packageFolder, usedPaths).filter(entry => {
      if (!pandocFriendly || isSafePandocAttachmentPath(entry.packagePath)) return true;
      const path = entry.emittedSourcePath ?? entry.packagePath;
      packageWarnings.push({ code: "unsafe-pandoc-setting", target: `attachments.${path}`,
        message: `Omitted attachment ${path} because its file type is not allowed in a Pandoc package.` });
      return false;
    }),
    options.includePrivate === true,
    options.knownPrivateReferences ?? [],
    options.resolveLinkpath,
    options.privacyDecisions ?? [],
    packageWarnings,
  );
  const traces = new PrivateTraceDigests(options.knownPrivateReferences ?? [], [], [], options.resolveLinkpath, plan.privateTraceDigests);
  // Check the actual transfer fields after final filename allocation and
  // before metadata/README/manifest construction, including hand-authored plans.
  for (let index = artifactCopies.length - 1; index >= 0; index--) {
    const entry = artifactCopies[index];
    if (options.includePrivate !== true && entry.bytes && traces.matches(entry.sourcePath ?? entry.packagePath, entry.bytes)) {
      artifactCopies.splice(index, 1);
      const path = entry.sourcePath ?? entry.packagePath;
      plan = { ...plan, filesLeftOut: [...(plan.filesLeftOut ?? []), { path, reason: PRIVATE_TRACE_COPY_OMISSION, private: true }] };
      packageWarnings.push({ code: "embedded-artifact-omitted", target: path, message: `Left out: ${PRIVATE_TRACE_COPY_OMISSION} (${path}).` });
      continue;
    }
    if (!/\.(?:ab1|abi)$/i.test(entry.packagePath)) continue;
    if (!entry.bytes) throw new Error(`ABIF artifact bytes are unavailable: ${entry.name}`);
    entry.sourceChecksum ??= sha256HexFromBytes(entry.bytes);
    const sanitized = sanitizeAbifForTransfer(entry.bytes, basename(entry.packagePath).replace(/\.[^.]+$/, ""));
    if (!sanitized.ok) throw new Error(`Cannot sanitize ABIF artifact ${entry.name}: ${sanitized.reason}`);
    entry.bytes = sanitized.bytes;
    if (options.includePrivate === true || !findNotebookExportAbifPrivacyOccurrences(
      sanitized.attestation, entry.sourcePath ?? entry.packagePath, options.knownPrivateReferences ?? [],
    ).length) continue;
    artifactCopies.splice(index, 1);
    const path = entry.sourcePath ?? entry.packagePath;
    plan = { ...plan, filesLeftOut: [...(plan.filesLeftOut ?? []), { path, reason: PRIVATE_TRACE_OMISSION, private: true }] };
    packageWarnings.push({ code: "embedded-artifact-omitted", target: path, message: `Left out: ${path} (${PRIVATE_TRACE_OMISSION}).` });
  }
  const readmeEntry: NotebookExportPackageEntry = {
    kind: "readme",
    name: "README.md",
    packagePath: entryPath,
  };

  // Package path allocation is the final authority: it includes portable
  // sanitization, truncation, and collision suffixes. Rebind the artifact
  // entities in the already-built RO-Crate JSON-LD to those final paths so a
  // consumer never follows an @id that differs from the file actually written.
  const metadataEntry: NotebookExportPackageEntry = {
    kind: "metadata",
    name: basename(metadataPath),
    packagePath: metadataPath,
    content: rewriteRoCrateArtifactIds(
      plan.roCrateMetadataJson,
      plan.artifacts,
      artifactCopies,
      packageFolder,
    ),
  };

  const citationKeys: string[] = [];
  let cslEntry: NotebookExportPackageEntry | undefined;
  let pandocEntry: NotebookExportPackageEntry | undefined;
  let filterEntry: NotebookExportPackageEntry | undefined;
  let siunitxLoaded = false;
  let documentEntry: NotebookExportPackageEntry | undefined;
  // Each copy file's own text, where rendering it alone needs more rewriting
  // than the complete document, which reads the shared text, can bear.
  const copiesAlone = new Map<NotebookExportPackageEntry, string>();
  // The notes each note copy embeds, which the DOCX can only link.
  const noteEmbeds = new Map<NotebookExportPackageEntry, string[]>();

  if (pandocFriendly) hydratePandocFallbackSnapshots(
    [...noteCopies, ...operationReportCopies],
    collectNoteFacts(plan),
    noteContents,
    options.includePrivate === true,
    options.knownPrivateReferences ?? [],
    options.resolveLinkpath,
  );
  // Stamp reviewed ranges before gel links or reference definitions move
  // them. Carry that same shadow through the package-only rewrites below.
  const gelReview = options.includePrivate !== true
    && [...noteCopies, ...operationReportCopies].some(copy => copy.content?.includes("## Gel"))
    ? mapReviewedDocumentNotes([...noteCopies, ...operationReportCopies], options.privacyDecisions ?? [], plan.plainTextOccurrences)
    : undefined;
  const regeneratedGels = regenerateSharedDigestGels(
    [...noteCopies, ...operationReportCopies], artifactCopies, packageFolder, usedPaths, options, gelReview?.copies, plan.digestGelOmissions,
  );
  if (regeneratedGels.size) {
    const replaced = (path: string) => regeneratedGels.has(digestGelPathKey(path));
    plan = { ...plan, filesLeftOut: plan.filesLeftOut?.filter(file => !replaced(file.path)) };
    for (let index = packageWarnings.length - 1; index >= 0; index--) {
      const warning = packageWarnings[index];
      if (warning.target && replaced(warning.target) && ["missing-artifact-file", "missing-linked-object", "plain-note-path",
        "secret-artifact-blocked", "embedded-artifact-omitted"].includes(warning.code)) packageWarnings.splice(index, 1);
    }
  }
  retargetNoteSources([...noteCopies, ...operationReportCopies, ...(gelReview?.copies ?? [])], packageFolder, options.resolveLinkpath);
  const documentReview = options.includePrivate !== true
    ? gelReview ?? mapReviewedDocumentNotes([...noteCopies, ...operationReportCopies], options.privacyDecisions ?? [], plan.plainTextOccurrences, pandocFriendly)
    : undefined;
  const filesLeftOut = (plan.filesLeftOut ?? []).map((file) => file.path);
  rewriteUnsharedNoteLinks(
    [...noteCopies, ...operationReportCopies, ...artifactCopies],
    plan.linkedNotesOutsidePackage ?? [],
    options.resolveLinkpath,
    filesLeftOut,
  );
  const readmeKey = portableIdentityKey(entryPath);
  const renamedNotes = displacedNotes.filter(moved => portableIdentityKey(moved.natural) === readmeKey);
  if (renamedNotes.length) retargetRenamedNoteLinks(
    [...noteCopies, ...operationReportCopies, ...artifactCopies], renamedNotes, packageFolder,
    plan.linkedNotesOutsidePackage ?? [], options.resolveLinkpath,
  );

  const linkReview = documentReview ?? gelReview;
  if (linkReview) {
    rewriteUnsharedNoteLinks(linkReview.copies, plan.linkedNotesOutsidePackage ?? [], options.resolveLinkpath, filesLeftOut);
    if (renamedNotes.length) retargetRenamedNoteLinks(linkReview.copies, renamedNotes, packageFolder,
      plan.linkedNotesOutsidePackage ?? [], options.resolveLinkpath);
  }

  if (pandocFriendly) {
    const { cslPath, pandocPath, documentPath, filterPath } = pandocPaths!;
    // Project decoded strings before YAML/JSON escaping, including object keys.
    // The serialized payload crosses the public guard again before hashing.
    const projectText = (text: string, sourcePath: string): string => {
      const credentialSafe = projectNotebookExportCredentialUrls({ sourcePath, content: text }).content ?? "";
      return options.includePrivate === true ? credentialSafe : projectNotebookExportPrivacyText(
        credentialSafe, sourcePath, "pandoc", options.knownPrivateReferences ?? [],
      );
    };
    const noteFacts = collectNoteFacts(plan);
    const pandocNoteCopies = [...noteCopies, ...operationReportCopies];
    // Artifacts are not Pandoc-rewritten, but public Markdown artifacts have
    // already been privacy-projected. Their final allocated paths still
    // participate in note-link resolution for nested notes.
    const pandocLinkCopies = [...pandocNoteCopies, ...artifactCopies];
    // Citation discovery must run against the captured source bytes before
    // any Pandoc rewrite.  Only these copies are in the included export
    // closure; do not scan the caller's complete vault-wide noteContents map.
    const collected = collectCitationKeys(noteCopies, operationReportCopies, plan, noteContents);
    const citationNotes = new Map<string, string>();
    const library = Object.assign(Object.create(null) as Record<string, CslJsonEntry>, collected.length ? includedNoteCslLibrary(pandocNoteCopies, plan, noteContents, citationNotes) : {}, options.cslLibrary);
    const references = buildCslReferences(collected, library);
    const metadataKeys = new Set(Object.keys(library).map((key) => key.toLowerCase()));
    for (const reference of references) {
      const key = reference.id.toLowerCase();
      const note = options.cslLibrary?.[reference.id] ? undefined : citationNotes.get(key);
      const message = !metadataKeys.has(key) ? missingCitationMessage(reference.id)
        : note ? incompleteCitationMessage(reference.id, reference, note) : undefined;
      if (message) packageWarnings.push({ code: "missing-citation-metadata", target: reference.id, message });
    }
    rewriteNoteCopiesForPandoc(noteCopies, noteFacts, noteContents, packageFolder, pandocLinkCopies, noteEmbeds);
    rewriteNoteCopiesForPandoc(operationReportCopies, noteFacts, noteContents, packageFolder, pandocLinkCopies, noteEmbeds);
    if (documentReview) rewriteNoteCopiesForPandoc(documentReview.copies, noteFacts, noteContents, packageFolder, pandocLinkCopies);
    for (const copy of [...pandocNoteCopies, ...(documentReview?.copies ?? [])]) {
      if (copy.content === undefined) continue;
      const target = `${copy.emittedSourcePath ?? copy.packagePath}:latex-placement`;
      copy.content = sanitizePandocPlacementAttributes(copy.content, () => {
        if (packageWarnings.some(warning => warning.target === target)) return;
        packageWarnings.push({ code: "unsafe-pandoc-setting", target,
          message: `Replaced an unsafe float placement in ${copy.emittedSourcePath ?? copy.packagePath} with the LaTeX default.` });
      });
    }
    citationKeys.push(...collected);

    cslEntry = {
      kind: "csl-references",
      name: basename(cslPath),
      packagePath: cslPath,
    };

    const writtenPaths = new Set([metadataPath, manifestPath, entryPath, cslPath, pandocPath, documentPath, filterPath,
      ...[...noteCopies, ...operationReportCopies, ...artifactCopies].map(copy => copy.packagePath)]
      .map(path => path.slice(packageFolder.length + 1)));
    const defaults = buildPandocDefaultsYaml(basename(cslPath), basename(filterPath), options.pandocDefaults, plan.root.title,
      text => projectText(text, pandocPath), packageWarnings, writtenPaths);
    pandocEntry = {
      kind: "pandoc-defaults",
      name: basename(pandocPath),
      packagePath: pandocPath,
      content: defaults.yaml,
    };
    siunitxLoaded = defaults.siunitxLoaded;
    // Generated from the same allowlist, so the whole-package render checks
    // Pandoc's own math nodes whatever the Markdown filter misread.
    filterEntry = {
      kind: "pandoc-filter",
      name: basename(filterPath),
      packagePath: filterPath,
      content: pandocMathFilterLua(siunitxLoaded),
    };
    // Citeproc and defaults metadata also parse Markdown; neither may supply
    // an unfiltered math node when dollar math is enabled for the document.
    cslEntry.content = stableJson(mapPandocStrings(references, text => sanitizePandocMath(projectText(text, cslPath), siunitxLoaded).markdown));
    // The defaults also accompany individual note copies. Filter those before
    // hashing, and apply the same transform to the privacy-review shadow.
    const shadows = new Set(documentReview?.copies);
    for (const copy of [...noteCopies, ...operationReportCopies, ...(documentReview?.copies ?? [])]) {
      if (copy.content !== undefined) {
        // Plain `pandoc` reads raw TeX in a copy with no dollar too, so every
        // copy passes, and its front matter passes as YAML: rendered alone,
        // the copy runs without the Lua filter's attribute rule.
        copy.content = pandocOrdinalText(pandocControlText(copy.content));
        const images = (text: string): string => safePandocImages(text, packageRelativeCopyPath(copy.packagePath, packageFolder), writtenPaths);
        const alone = shadows.has(copy) ? undefined : sanitizePandocCopyAlone(copy.content, siunitxLoaded, images);
        if (alone !== undefined) copiesAlone.set(copy, alone);
        copy.content = sanitizePandocNoteCopy(copy.content, siunitxLoaded, false, images);
      }
    }
    // Both recipient documents use the generated-Markdown materializer. The
    // dedicated path identifies the render input without a new writer kind.
    documentEntry = { kind: "readme", name: basename(documentPath), packagePath: documentPath };
  }

  // Display names are generated metadata, not reviewed note ranges. A public
  // note's own title can also name a private sequence; never exempt it.
  let withheldManifestNames = false;
  if (options.includePrivate !== true) for (const entry of buildManifestRows(metadataEntry, noteCopies, operationReportCopies, artifactCopies,
    cslEntry, pandocEntry, readmeEntry, documentEntry, filterEntry)) {
    try {
      assertNotebookExportProjectedPayloadsPublic([{ sourcePath: manifestPath, content: entry.name }], options.knownPrivateReferences ?? []);
    } catch (error) {
      if (!(error instanceof NotebookExportPrivacyError) || error.code !== "unsafe-public-projection") throw error;
      entry.name = "withheld";
      withheldManifestNames = true;
    }
  }
  if (withheldManifestNames) packageWarnings.push({ code: "manifest-name-withheld",
    message: "Names that match private source text are shown as “withheld” in the manifest and file list." });
  // One warning per note that embeds notes; the name is the one the README lists.
  for (const [copy, names] of noteEmbeds) {
    const one = names.length === 1;
    packageWarnings.push({ code: "note-embed-linked", target: copy.emittedSourcePath ?? copy.sourcePath ?? copy.packagePath,
      message: `${names.map(name => `‘${name}’`).join(", ")} ${one ? "is" : "are"} embedded in ‘${copy.name}’. In the DOCX ${one ? "it is a link" : "they are links"}, not the embedded ${one ? "note" : "notes"}.` });
  }
  readmeEntry.content = buildRecipientReadme(plan, packageFolder, metadataPath, manifestPath, [...noteCopies, ...operationReportCopies], artifactCopies, packageWarnings,
    pandocEntry && cslEntry && documentEntry && filterEntry ? { entryPath: documentEntry.packagePath, defaultsPath: pandocEntry.packagePath, referencesPath: cslEntry.packagePath, filterPath: filterEntry.packagePath } : undefined,
    options.includePrivate === true, options.knownPrivateReferences ?? []);

  // Source and emitted checksums intentionally occupy separate fields.  In
  // Pandoc mode a note's source bytes are not the bytes written to the
  // package, so carrying the source checksum in the manifest's `checksum`
  // column would make an apparently verifiable package lie about its bytes.
  const contentEntries = [metadataEntry, readmeEntry, ...noteCopies, ...operationReportCopies, ...artifactCopies];
  if (cslEntry) contentEntries.push(cslEntry);
  if (pandocEntry) contentEntries.push(pandocEntry);
  if (filterEntry) contentEntries.push(filterEntry);
  // Also guard hand-authored plans and include-private copies before hashing
  // their emitted bytes. Binary attachments remain exact evidence copies.
  for (const entry of contentEntries) {
    if (entry.content === undefined && !isNoteCopy(entry)
      && !isNotebookExportMarkdownArtifact(entry.sourcePath ?? entry.packagePath, entry.mimeType)
      && !/\.(?:gb|gbk|gbff|genbank)$/i.test(entry.packagePath)) continue;
    const emitted = getNotebookExportEntryBytes(entry, pandocFriendly);
    if (!emitted) continue;
    const projection = projectNotebookExportCredentialUrls({ sourcePath: entry.sourcePath ?? entry.packagePath, bytes: emitted });
    if (projection.redacted) {
      entry.sourceChecksum ??= entry.bytes != null ? sha256Bytes(entry.bytes) : entry.checksum ?? sha256Bytes(emitted);
      entry.content = projection.content;
      entry.bytes = projection.bytes;
    }
  }
  if (options.includePrivate !== true) assertNotebookExportProjectedPayloadsPublic(
    [cslEntry, pandocEntry].filter((entry): entry is NotebookExportPackageEntry => entry !== undefined)
      .map(entry => ({ sourcePath: entry.packagePath, bytes: getNotebookExportEntryBytes(entry, pandocFriendly) })),
    options.knownPrivateReferences ?? [],
  );
  for (const entry of contentEntries) hydratePackageEntryChecksums(entry, {
    pandocFriendly,
    sourceChecksum: entry.sourceChecksum,
  });
  // This generated input has no source snapshot of its own. Read only the
  // final projected/rebound payloads, never noteContents or vault originals.
  if (documentEntry) {
    const projected = projectNotebookExportCredentialUrls({
      sourcePath: documentEntry.packagePath,
      content: buildCompleteProjectDocument(plan, packageFolder, [...noteCopies, ...operationReportCopies], artifactCopies),
    });
    const math = sanitizePandocMath(projected.content ?? "", siunitxLoaded);
    documentEntry.content = math.markdown;
    if (math.hasMath) {
      // YAML strings can synthesize dollars/backslashes with Unicode escapes
      // after the Markdown filter. Metadata comes from our checked defaults;
      // never parse a sender's later YAML block as metadata with math enabled.
      pandocEntry!.content = pandocEntry!.content!.replace(/^from: .+$/m, `from: ${JSON.stringify(MATH_PANDOC_READER)}`);
      hydratePackageEntryChecksums(pandocEntry!, { pandocFriendly });
    }
    const remappedDecisions = documentReview ? remapDocumentReview(
      documentReview, plan, packageFolder, artifactCopies, documentEntry.packagePath, documentEntry.content,
      siunitxLoaded,
    ) : [];
    if (options.includePrivate !== true) assertNotebookExportProjectedPayloadsPublic([
      { sourcePath: documentEntry.packagePath, content: documentEntry.content },
    ], options.knownPrivateReferences ?? [], remappedDecisions);
    hydratePackageEntryChecksums(documentEntry, { pandocFriendly });
    // The complete document keeps "H": the package defaults load float. A
    // copy rendered alone does not, and LaTeX halts on [H] there.
    for (const copy of [...noteCopies, ...operationReportCopies]) {
      const alone = copiesAlone.get(copy);
      const own = alone === undefined ? copy.content
        : projectNotebookExportCredentialUrls({ sourcePath: copy.sourcePath ?? copy.packagePath, content: alone }).content;
      const placed = own === undefined ? undefined : sanitizePandocPlacementAttributes(own, undefined, false);
      if (placed === copy.content) continue;
      copy.content = placed;
      hydratePackageEntryChecksums(copy, { pandocFriendly, sourceChecksum: copy.sourceChecksum });
    }
  }
  // Artifact checksums are known only after the copy payloads are hydrated;
  // perform one final JSON-LD pass so RO-Crate metadata describes those exact
  // emitted bytes as well as their collision-resolved internal paths.
  // This rewrite starts from the original metadata, so it must cross the
  // credential boundary again before either serialization or hashing.
  const finalMetadata = projectNotebookExportCredentialUrls({
    sourcePath: metadataEntry.packagePath,
    content: rewriteRoCrateArtifactIds(
      plan.roCrateMetadataJson,
      plan.artifacts,
      artifactCopies,
      packageFolder,
    ),
  });
  metadataEntry.content = finalMetadata.content;
  metadataEntry.bytes = finalMetadata.bytes;
  hydratePackageEntryChecksums(metadataEntry, { pandocFriendly, sourceChecksum: metadataEntry.sourceChecksum });

  const manifestRows = buildManifestRows(
    metadataEntry,
    noteCopies,
    operationReportCopies,
    artifactCopies,
    cslEntry,
    pandocEntry,
    readmeEntry,
    documentEntry,
    filterEntry,
  );
  const manifestTsv = manifestRowsToTsv(manifestRows, options.privacyDecisions ?? [], pandocFriendly);
  const manifestEntry: NotebookExportPackageEntry = {
    kind: "manifest",
    name: basename(manifestPath),
    packagePath: manifestPath,
    content: manifestTsv,
  };
  manifestEntry.packageChecksum = sha256Text(manifestTsv);
  manifestEntry.emittedChecksum = manifestEntry.packageChecksum;

  const entries: NotebookExportPackageEntry[] = [
    metadataEntry,
    manifestEntry,
    readmeEntry,
    ...noteCopies,
    ...operationReportCopies,
    ...artifactCopies,
  ];
  if (cslEntry) entries.push(cslEntry);
  if (pandocEntry) entries.push(pandocEntry);
  if (documentEntry) entries.push(documentEntry);
  if (filterEntry) entries.push(filterEntry);

  // Check exact emitted bytes last, including the manifest, generated sidecars
  // and opaque evidence. Refuse the plan before a writer receives any files.
  assertPackageCredentialsAbsent(entries, pandocFriendly);
  // Restore evidence is vault-only even when the recipient includes private data.
  assertNotebookExportProjectedPayloadsPublic(entries.map(entry => ({
    sourcePath: entry.packagePath, bytes: getNotebookExportEntryBytes(entry, pandocFriendly),
  })), []);
  const copyReview = documentReview ?? (regeneratedGels.size ? gelReview : undefined) ?? (options.includePrivate === true ? undefined : mapReviewedDocumentNotes([...noteCopies, ...operationReportCopies],
    options.privacyDecisions ?? [], plan.plainTextOccurrences, pandocFriendly));
  const copyDecisions = copyReview?.copies.flatMap(copy => {
    const entry = entries.find(entry => entry.sourcePath === copy.sourcePath && isNoteCopy(entry));
    return entry ? remapMarkedReview(copyReview, entry.sourcePath ?? entry.packagePath,
      new TextDecoder().decode(getNotebookExportEntryBytes(entry, pandocFriendly)),
      new TextDecoder().decode(getNotebookExportEntryBytes(copy, pandocFriendly))) : [];
  }) ?? [];
  // GenBank is emitted without the Markdown/Pandoc transform. Its own
  // reviewed ranges still need to reach the exact-byte guard; note approvals
  // cannot authorize a separate artifact occurrence.
  copyDecisions.push(...(options.privacyDecisions ?? []).filter(decision => decision.fieldPath === "artifact.content"
    && artifactCopies.some(entry => entry.generatedFrom && entry.sourcePath === decision.sourcePath
      && /\.(?:gb|gbk|gbff|genbank)$/i.test(entry.packagePath))));
  if (options.includePrivate !== true) assertNotebookExportProjectedPayloadsPublic(
    // ABIF's typed-field/DNA check runs above; numeric-array prose is outside
    // the accidental-disclosure model.
    entries.filter(entry => entry !== documentEntry && !/\.(?:ab1|abi)$/i.test(entry.packagePath))
      .map(entry => ({ sourcePath: entry.sourcePath ?? entry.packagePath, bytes: getNotebookExportEntryBytes(entry, pandocFriendly) })),
    options.knownPrivateReferences ?? [], copyDecisions,
  );

  const result: NotebookExportPackagePlan = {
    packageFolder,
    metadataPath,
    manifestPath,
    entryPath,
    manifestTsv,
    entries,
    noteCopies,
    operationReportCopies,
    artifactCopies,
    warnings: packageWarnings,
    manifestChecksum: manifestEntry.packageChecksum,
  };
  if (regeneratedGels.size) result.includedFigureSources = regeneratedGels;

  if (pandocFriendly) {
    result.pandocFriendly = true;
    if (cslEntry) result.cslReferencesPath = cslEntry.packagePath;
    if (pandocEntry) result.pandocDefaultsPath = pandocEntry.packagePath;
    if (documentEntry) result.documentInputPath = documentEntry.packagePath;
    result.citationKeys = citationKeys;
  }

  return result;
}

/**
 * Verify a package after it has been materialized.  The verifier is pure and
 * accepts bytes read back from either an Obsidian vault or a filesystem; it
 * therefore catches a transformed-Pandoc checksum drift, stale manifest row,
 * path collision, and RO-Crate internal-file reference before the caller
 * reports a successful export.
 */
export function verifyNotebookExportPackageMaterialization(
  plan: NotebookExportPackagePlan,
  materialized: readonly NotebookExportMaterializedFile[] | ReadonlyMap<string, ArrayBuffer | Uint8Array>,
): NotebookExportPackageVerification {
  const errors: string[] = [];
  const byPath = new Map<string, NotebookExportMaterializedFile>();
  const materializedPortablePaths = new Map<string, string>();
  const registerMaterializedPath = (packagePathValue: string, bytes: ArrayBuffer | Uint8Array): void => {
    if (!isSafePackageInternalPath(packagePathValue, plan.packageFolder)) {
      errors.push(`Materialized package path escapes its package folder: ${packagePathValue}`);
    }
    const key = normalizePath(packagePathValue);
    const portableKey = portableIdentityKey(key);
    const priorPortablePath = materializedPortablePaths.get(portableKey);
    if (priorPortablePath && priorPortablePath !== packagePathValue) {
      errors.push(`Portable materialized package path collision: ${priorPortablePath} and ${packagePathValue}`);
    } else if (!priorPortablePath) {
      materializedPortablePaths.set(portableKey, packagePathValue);
    }
    if (byPath.has(key)) errors.push(`Duplicate materialized package path: ${packagePathValue}`);
    byPath.set(key, { packagePath: packagePathValue, bytes });
  };
  if (materialized instanceof Map) {
    for (const [packagePathValue, bytes] of materialized as ReadonlyMap<string, ArrayBuffer | Uint8Array>) registerMaterializedPath(packagePathValue, bytes);
  } else {
    for (const file of materialized as readonly NotebookExportMaterializedFile[]) {
      registerMaterializedPath(file.packagePath, file.bytes);
    }
  }
  const entriesByPath = new Map<string, NotebookExportPackageEntry>();
  const plannedPortablePaths = new Map<string, string>();
  for (const entry of plan.entries) {
    const key = normalizePath(entry.packagePath);
    const portableKey = portableIdentityKey(key);
    const priorPortablePath = plannedPortablePaths.get(portableKey);
    if (priorPortablePath && priorPortablePath !== entry.packagePath) {
      errors.push(`Portable planned package path collision: ${priorPortablePath} and ${entry.packagePath}`);
    } else if (!priorPortablePath) {
      plannedPortablePaths.set(portableKey, entry.packagePath);
    }
    if (entriesByPath.has(key)) errors.push(`Duplicate planned package path: ${entry.packagePath}`);
    entriesByPath.set(key, entry);
    const materializedFile = byPath.get(key);
    if (!materializedFile) {
      errors.push(`Missing materialized package entry: ${entry.packagePath}`);
      continue;
    }
    const actualChecksum = sha256Bytes(materializedFile.bytes);
    const expectedPackageChecksum = entry.packageChecksum ?? entry.emittedChecksum;
    if (!isSha256(expectedPackageChecksum)) {
      errors.push(`Missing exact emitted SHA-256 for ${entry.packagePath}.`);
    } else if (actualChecksum !== normalizeSha256(expectedPackageChecksum)) {
      errors.push(`Checksum mismatch for ${entry.packagePath}: expected ${expectedPackageChecksum}, got ${actualChecksum}.`);
    }
    const expectedBytes = getNotebookExportEntryBytes(entry, plan.pandocFriendly === true);
    if (expectedBytes && !bytesEqual(expectedBytes, materializedFile.bytes)) {
      errors.push(`Materialized bytes differ from planned payload: ${entry.packagePath}`);
    }
    if (!isSafePackageInternalPath(entry.packagePath, plan.packageFolder)) {
      errors.push(`Package entry escapes its package folder: ${entry.packagePath}`);
    }
  }
  for (const key of byPath.keys()) {
    if (!entriesByPath.has(key)) errors.push(`Unexpected materialized package path: ${key}`);
  }

  const manifest = byPath.get(normalizePath(plan.manifestPath));
  let checkedManifestRows = 0;
  if (!manifest) {
    errors.push(`Manifest was not materialized: ${plan.manifestPath}`);
  } else {
    const actualManifestChecksum = sha256Bytes(manifest.bytes);
    if (plan.manifestChecksum && actualManifestChecksum !== plan.manifestChecksum) {
      errors.push(`Manifest checksum mismatch: expected ${plan.manifestChecksum}, got ${actualManifestChecksum}.`);
    }
    const parsed = parseManifestRows(new TextDecoder().decode(new Uint8Array(manifest.bytes)), errors);
    for (const row of parsed) {
      if (!isSafePackageInternalPath(row.packagePath, plan.packageFolder)) {
        errors.push(`Manifest package path escapes its package folder: ${row.packagePath}`);
        continue;
      }
      const rowKey = normalizePath(row.packagePath);
      const entry = entriesByPath.get(rowKey);
      if (!entry) {
        errors.push(`Manifest references an unplanned package path: ${row.packagePath}`);
        continue;
      }
      checkedManifestRows++;
      const expectedPackageChecksum = entry.packageChecksum ?? entry.emittedChecksum;
      if (!isSha256(row.checksum)) {
        errors.push(`Manifest emitted checksum is not a SHA-256: ${row.packagePath}`);
      } else if (!isSha256(expectedPackageChecksum) || normalizeSha256(row.checksum) !== normalizeSha256(expectedPackageChecksum)) {
        errors.push(`Manifest emitted checksum disagrees with package entry: ${row.packagePath}`);
      }
      if (row.sourceChecksum && entry.sourceChecksum && row.sourceChecksum !== entry.sourceChecksum) {
        errors.push(`Manifest source checksum disagrees with package entry: ${row.packagePath}`);
      }
    }
    const expectedManifestRows = [...byPath.keys()].filter((key) => key !== normalizePath(plan.manifestPath)).length;
    if (checkedManifestRows !== expectedManifestRows) {
      errors.push(`Manifest row count does not match materialized package entries: expected ${expectedManifestRows}, got ${checkedManifestRows}.`);
    }
  }

  const metadata = byPath.get(normalizePath(plan.metadataPath));
  const checkedRoCratePaths = metadata
    ? verifyRoCrateInternalPaths(plan, new TextDecoder().decode(new Uint8Array(metadata.bytes)), errors)
    : 0;
  return {
    ok: errors.length === 0,
    errors,
    checkedEntries: plan.entries.length,
    checkedManifestRows,
    checkedRoCratePaths,
  };
}

export function assertNotebookExportPackageSelfVerified(
  plan: NotebookExportPackagePlan,
  materialized: readonly NotebookExportMaterializedFile[] | ReadonlyMap<string, ArrayBuffer | Uint8Array>,
): NotebookExportPackageVerification {
  const verification = verifyNotebookExportPackageMaterialization(plan, materialized);
  if (!verification.ok) {
    throw new Error(`Notebook export package self-verification failed: ${verification.errors.join("; ")}`);
  }
  return verification;
}

// Short aliases keep integration call sites readable and preserve a stable
// name for external package/bridge consumers.
export const verifyNotebookExportPackage = verifyNotebookExportPackageMaterialization;
export const assertNotebookExportPackageVerified = assertNotebookExportPackageSelfVerified;

/**
 * Return the exact byte payload promised by a package entry.
 *
 * This is deliberately byte-first for ordinary copies and text-first for
 * Pandoc note copies. A UTF-8 BOM is a byte in the source snapshot; decoding
 * it to text and comparing strings would make the planner and materializer
 * disagree about the emitted payload.
 */
export function getNotebookExportEntryBytes(
  entry: NotebookExportPackageEntry,
  pandocFriendly: boolean,
): Uint8Array | undefined {
  if (entry.kind === "manifest") return typeof entry.content === "string" ? new TextEncoder().encode(entry.content) : undefined;
  if (!pandocFriendly && isNoteCopy(entry) && entry.bytes != null) {
    return entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
  }
  if (typeof entry.content === "string") return new TextEncoder().encode(entry.content);
  if (entry.bytes != null) return entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
  return undefined;
}

function parseManifestRows(text: string, errors: string[]): Array<{ packagePath: string; checksum: string; sourceChecksum: string }> {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  while (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) {
    errors.push("Manifest is empty.");
    return [];
  }
  const header = lines.shift()?.split("\t");
  const expected = MANIFEST_COLUMNS;
  if (!header || header.length !== expected.length || header.some((value, index) => value !== expected[index])) {
    errors.push("Manifest header is not the current deterministic export schema.");
    return [];
  }
  const rows: Array<{ packagePath: string; checksum: string; sourceChecksum: string }> = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const cells = line.split("\t");
    if (cells.length !== expected.length) {
      errors.push("Manifest contains a malformed row.");
      continue;
    }
    const packagePath = cells[2];
    const key = normalizePath(packagePath);
    if (seen.has(key)) errors.push(`Manifest contains duplicate package path: ${packagePath}`);
    seen.add(key);
    rows.push({ packagePath, checksum: cells[4], sourceChecksum: cells[5] });
  }
  return rows;
}

function verifyRoCrateInternalPaths(plan: NotebookExportPackagePlan, text: string, errors: string[]): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    errors.push("RO-Crate metadata is not valid JSON after materialization.");
    return 0;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { "@graph"?: unknown })["@graph"])) {
    errors.push("RO-Crate metadata is missing a valid @graph array after materialization.");
    return 0;
  }
  const graph = (parsed as { "@graph": Array<Record<string, unknown>> })["@graph"];
  const ids = new Set(graph.map((node) => typeof node?.["@id"] === "string" ? node["@id"] : ""));
  const artifactCopiesByRelativePath = new Map(
    plan.artifactCopies.map((entry) => [packageRelativeCopyPath(entry.packagePath, plan.packageFolder), entry]),
  );
  const artifactRelativePaths = new Set(artifactCopiesByRelativePath.keys());
  let checked = 0;
  for (const node of graph) {
    const id = typeof node?.["@id"] === "string" ? node["@id"] : "";
    if (isRoCrateFileEntity(node) && id) {
      checked++;
      if (!isSafeRelativePath(id) || !artifactRelativePaths.has(normalizePath(id))) {
        errors.push(`RO-Crate file entity points outside the emitted package: ${id}`);
      } else {
        const copy = artifactCopiesByRelativePath.get(normalizePath(id));
        const expectedChecksum = copy?.packageChecksum ?? copy?.emittedChecksum;
        const emittedChecksum = typeof node.sha256 === "string" ? node.sha256 : undefined;
        if (!isSha256(expectedChecksum) || !isSha256(emittedChecksum) || normalizeSha256(expectedChecksum) !== normalizeSha256(emittedChecksum)) {
          errors.push(`RO-Crate emitted checksum disagrees with package bytes: ${id}`);
        }
        if (copy?.bytes != null && typeof node.contentSize === "number" && node.contentSize !== byteLength(copy.bytes)) {
          errors.push(`RO-Crate contentSize disagrees with emitted bytes: ${id}`);
        }
      }
    }
    checkRoCrateReferences(node, ids, errors);
  }
  for (const path of artifactRelativePaths) {
    if (!graph.some((node) => isRoCrateFileEntity(node) && normalizePath(String(node?.["@id"] ?? "")) === normalizePath(path))) {
      errors.push(`RO-Crate metadata is missing an entity for emitted artifact: ${path}`);
    }
  }
  return checked;
}

/**
 * Return true only for graph nodes that describe emitted file/media bytes.
 * A research article is also represented as `ScholarlyArticle`, but its
 * fragment ID identifies the graph entity rather than a package file. PDF
 * artifacts retain that type in our RO-Crate output; their file metadata and
 * package-relative ID distinguish them from the article root.
 */
function isRoCrateFileEntity(node: Record<string, unknown>): boolean {
  const typeValue = node?.["@type"];
  const types = Array.isArray(typeValue)
    ? typeValue.filter((value): value is string => typeof value === "string")
    : typeof typeValue === "string" ? [typeValue] : [];
  if (types.some((type) => ["File", "MediaObject", "ImageObject", "AudioObject", "VideoObject"].includes(type))) {
    return true;
  }
  if (!types.includes("ScholarlyArticle")) return false;
  const id = typeof node?.["@id"] === "string" ? node["@id"] : "";
  if (!id || id.startsWith("#")) return false;
  return node.sha256 !== undefined || node.contentSize !== undefined || node.encodingFormat !== undefined;
}

function checkRoCrateReferences(value: unknown, ids: Set<string>, errors: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) checkRoCrateReferences(item, ids, errors);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
    if (childKey === "@id" && typeof child === "string" && !child.startsWith("http") && !child.startsWith("urn:") && !ids.has(child)) {
      errors.push(`RO-Crate internal @id reference is unresolved: ${child}`);
    }
    checkRoCrateReferences(child, ids, errors);
  }
}

function isSha256(value: string | undefined): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(normalizeSha256(value));
}

function isStrongSha256Revision(value: string): boolean {
  const clean = value.trim().replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean);
}

function normalizeSha256(value: string | undefined): string {
  return (value ?? "").trim().replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
}

function bytesEqual(left: Uint8Array, right: ArrayBuffer | Uint8Array): boolean {
  const other = right instanceof Uint8Array ? right : new Uint8Array(right);
  if (left.byteLength !== other.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== other[index]) return false;
  return true;
}

function isSafePackageInternalPath(value: string, packageFolder: string): boolean {
  if (!isSafeRelativePath(value) || !isSafeRelativePath(packageFolder)) return false;
  const path = normalizePath(value);
  const folder = normalizePath(packageFolder).replace(/\/+$/, "");
  return path === folder || (folder.length > 0 && path.startsWith(`${folder}/`) && isSafeRelativePath(path.slice(folder.length + 1)));
}

function isSafeRelativePath(value: string): boolean {
  const raw = String(value ?? "").trim().replace(/\\/g, "/");
  if (
    !raw
    || raw.startsWith("/")
    || raw.startsWith("~/")
    || raw.startsWith("//")
    || /^[A-Za-z]:/.test(raw)
    || /^[a-z][a-z0-9+.-]*:/i.test(raw)
  ) {
    return false;
  }
  const rawSegments = raw.split("/");
  if (rawSegments.some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  const path = normalizePath(raw);
  return Boolean(path);
}

export function safePackageFolderName(value: string): string {
  const clean = safePathSegment(value)
    .replace(/\s+/g, " ")
    .trim();
  return clean || "notebook-export";
}

export function packagePath(packageFolder: string, relativePath: string): string {
  const folder = sanitizePackageFolder(packageFolder);
  const cleanRelative = sanitizeRelativePath(relativePath);
  const combined = cleanRelative ? `${folder}/${cleanRelative}` : folder;
  if (combined.length <= MAX_PACKAGE_PATH_LENGTH) return combined;
  const slash = combined.lastIndexOf("/");
  if (slash < 0) return truncatePathLeaf(combined, MAX_PACKAGE_PATH_LENGTH);
  const prefix = combined.slice(0, slash);
  const leaf = combined.slice(slash + 1);
  const maxPrefix = Math.max(1, MAX_PACKAGE_PATH_LENGTH - 17);
  const boundedPrefix = prefix.length > maxPrefix ? prefix.slice(0, maxPrefix) : prefix;
  const available = Math.max(16, MAX_PACKAGE_PATH_LENGTH - boundedPrefix.length - 1);
  return `${boundedPrefix}/${truncatePathLeaf(leaf, available)}`;
}

/**
 * Convert Obsidian-flavored markdown to a Pandoc-friendly form. Exported so
 * tests, the materializer, and the modal can apply the same rules.
 */
export function pandocFriendlyMarkdown(source: string, options: PandocFriendlyMarkdownOptions = {}): string {
  if (!source) return source;
  const rewriteBody = (chunk: string): string => {
    let text = chunk;

    // Drop %%inline comments%% — Obsidian-only syntax that Pandoc would render literally.
    text = text.replace(/%%[\s\S]*?%%/g, "");

    // Strip block reference IDs ("^block-id" at end of a line). These are
    // Obsidian-only and have no Pandoc equivalent.
    text = text.replace(/(^|[^\\])\s+\^[A-Za-z0-9][A-Za-z0-9-]*(?=\s|$)/gm, "$1");

    // Normalize Obsidian-style wiki links → relative markdown links.
    // Keep attachment embeds (`![[fig.png]]`) -> `![fig.png](fig.png)` so
    // Pandoc/Markdown renderers resolve them as media references.
    text = text.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => {
      const cleanTarget = String(target).replace(/\\+$/, "").trim();
      const cleanAlias = (alias != null ? String(alias) : cleanTarget).trim();
      // Obsidian reads `|560` or `|560x300` on an embed as a size, not a caption.
      const size = /^(\d+)(?:x(\d+))?$/.exec(cleanAlias);
      const path = cleanTarget.split("#")[0];
      // A note embed (`![[Note]]`, or a dotted name such as `pcDNA3.1` that the
      // package copied as Markdown) is no image: write a link to the note's
      // copy, as `[[Note]]` does. Only an attachment stays an image.
      if (!/\.(?!md$)[A-Za-z0-9]+$/i.test(path) || /\.md$/i.test(resolveIndexedPandocTarget(path, options.noteIndex) ?? "")) {
        // The text is the note's name and any `#Heading`, as written.
        const name = basename(path).replace(/\.md$/i, "");
        options.onNoteEmbed?.(name || cleanTarget);
        return `[${(size || alias == null ? "" : cleanAlias) || name + cleanTarget.slice(path.length)}](${pandocLinkTarget(cleanTarget, options.noteIndex, options.currentPath)})`;
      }
      const copied = resolveIndexedPandocTarget(cleanTarget, options.noteIndex);
      const destination = copied ? relativePackageLinkTarget(copied, options.currentPath) : cleanTarget;
      const attributes = size ? `{width=${size[1]}px${size[2] ? ` height=${size[2]}px` : ""}}` : "";
      return `![${size ? cleanTarget : cleanAlias}](${encodeForLink(destination)})${attributes}`;
    });
    text = text.replace(/(?<!\\)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => {
      const cleanTarget = String(target).replace(/\\+$/, "").trim();
      const cleanAlias = (alias != null ? String(alias) : cleanTarget).trim();
      return `[${cleanAlias}](${pandocLinkTarget(cleanTarget, options.noteIndex, options.currentPath)})`;
    });

    return text;
  };

  // YAML frontmatter is already valid source data. Rewriting it as Markdown
  // prose is unsafe: a whitespace matcher can consume the newline after a
  // mapping key and turn a nested list such as `artifacts:\n  - name: ...`
  // into the invalid scalar `artifacts: "- name: ..."`. Preserve the entire
  // delimiter-plus-frontmatter prefix byte-for-byte and transform only the
  // body that follows it.
  const split = splitYamlFrontmatter(String(source));
  const body = rewriteOutsideFencedBlocks(split?.body ?? String(source), rewriteBody);
  return (split?.prefix ?? "") + (options.deferImages ? body : safePandocImages(body, options.currentPath));
}

function safePandocImages(source: string, currentPath = "", written?: ReadonlySet<string>): string {
  const key = (value: string): string => value.normalize("NFC").toLowerCase();
  const paths = new Map([...written ?? []].map(file => [key(file), file]));
  return mapNotebookExportNoteLinks(source, (target, _label, image) => {
    if (!image) return;
    const path: string = decodedPrivacyText(target.replace(/\\([!-/:-@[-`{-~])/g, "$1")).text.replace(/\\/g, "/").replace(/[\x00-\x1f\x7f]/g, "");
    const folder = currentPath.split("/").slice(0, -1);
    const from = (base: string[]): string | undefined => {
      const parts = [...base];
      if (target && !_label.includes("![") && !/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(path.replace(/ /g, "")) && path.split("/").every(part => part === ".." ? parts.pop() !== undefined : (part && part !== "." && parts.push(part), true)) && !/^[a-z][a-z\d+.-]*:/i.test(parts.join("/")) && (!written || (paths.has(key(parts.join("/"))) && /\.(?:png|jpe?g|gif|svg|pdf|webp|bmp|tiff?)$/i.test(parts.join("/"))))) return written?.has(parts.join("/")) ? parts.join("/") : paths.get(key(parts.join("/"))) ?? parts.join("/");
    };
    // An exact file name wins over a match that differs only in case or Unicode form.
    const exact = written && !path.includes("/") ? [...written].filter(file => file.split("/").pop() === path) : [];
    const named = exact.length ? exact : written && !path.includes("/") ? [...written].filter(file => key(file.split("/").pop()!) === key(path)) : [];
    const found = from(folder) ?? (folder.length && written && !/^\.\.?\//.test(path) ? from([]) : undefined) ?? (named.length === 1 ? from(named[0].split("/").slice(0, -1)) : undefined);
    if (found !== undefined) return target === found ? undefined : `![${_label}](${encodeForLink(found)})`;
    return (target || _label).replace(/[!-/:-@[-`{-~]/g, "\\$&") + "\u0000";
  }, true).replace(/\u0000(?:\{[^}\n]*\})?/g, "");
}

/**
 * Extract `[@citekey]` tokens from a markdown body. Pandoc-style only —
 * `[[wikilinks]]` and other syntactic siblings are ignored. Order is preserved
 * for stable manifest output.
 */
export function extractPandocCitationKeys(source: string): string[] {
  if (!source) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  // Citations inside fenced code/data are examples or payloads, not document
  // citations. Keep them out of the generated CSL sidecar just as rewrites
  // leave their bytes untouched.
  rewriteOutsideFencedBlocks(source, (chunk) => {
    for (const group of chunk.matchAll(CITATION_GROUP_PATTERN)) {
      const contents = String(group[1] ?? "");
      for (const match of contents.matchAll(CITATION_KEY_PATTERN)) {
        const key = String(match[1] ?? "").trim();
        if (!key) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
      }
    }
    return chunk;
  });
  return keys;
}

interface MarkdownFrontmatterSplit {
  prefix: string;
  body: string;
}

function splitYamlFrontmatter(source: string): MarkdownFrontmatterSplit | null {
  const opening = source.match(/^\uFEFF?---[ \t]*(?:\r\n|\n|\r)/);
  if (!opening) return null;
  const bodyStart = opening[0].length;
  const closing = /^---[ \t]*(?:\r\n|\n|\r|$)/m.exec(source.slice(bodyStart));
  if (!closing) return null;
  const bodyOffset = bodyStart + closing.index + closing[0].length;
  return {
    prefix: source.slice(0, bodyOffset),
    body: source.slice(bodyOffset),
  };
}

/** Build a CSL JSON array (deterministic order) from raw citation keys. */
export function buildCslReferences(
  keys: readonly string[],
  library: Record<string, CslJsonEntry> | undefined,
): CslJsonEntry[] {
  const seen = new Set<string>();
  const out: CslJsonEntry[] = [];
  const byKey = new Map(Object.entries(library ?? {}).map(([key, entry]) => [key.toLowerCase(), entry]));
  for (const key of keys) {
    const clean = String(key).trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    const seed = byKey.get(clean.toLowerCase());
    out.push(mapJsonStringValues(seed ? { ...seed, id: clean } : stubCslEntry(clean), redactCredentialUrlValue) as CslJsonEntry);
  }
  return out.sort((a, b) => codeUnitOrder(a.id, b.id));
}

/** A copy whose path took a collision suffix, with the path it asked for. */
interface DisplacedCopy { entry: NotebookExportPackageEntry; natural: string }

function packageCopies(
  entries: NotebookExportManifestEntry[],
  kind: "research-object" | "operation-report" | "artifact",
  packageFolder: string,
  used: Set<string>,
  displaced?: DisplacedCopy[],
): NotebookExportPackageEntry[] {
  return entries
    .filter((entry) => entry.kind === kind)
    .map((entry) => {
      const sourcePath = entry.sourcePath || entry.manifestPath;
      // The package path comes from the projected name; `sourcePath` stays
      // the vault file that the writer reads.
      const emittedSourcePath = redactCredentialUrls(entry.emittedSourcePath || sourcePath);
      const fallbackName = entry.name || emittedSourcePath || kind;
      const relativePath = sanitizeRelativePath(emittedSourcePath || fallbackName);
      const natural = packagePath(packageFolder, relativePath || safePathSegment(fallbackName));
      const packagePathValue = uniquifyPath(natural, used);
      const copy: NotebookExportPackageEntry = {
        kind,
        name: entry.name || basename(packagePathValue),
        packagePath: packagePathValue,
        sourcePath,
        emittedSourcePath,
        content: entry.content,
        bytes: entry.bytes,
        checksum: entry.checksum,
        mimeType: entry.mimeType,
        // `sourceChecksum` remains the authoritative pre-redaction hash for
        // public note copies. Pure plans without an explicit source hash let
        // the checksum hydrator derive it from captured bytes.
        sourceChecksum: entry.sourceChecksum,
        revision: entry.revision,
        generatedFrom: entry.generatedFrom,
        genBankStatus: entry.genBankStatus,
      };
      if (displaced && packagePathValue !== natural) displaced.push({ entry: copy, natural });
      return copy;
  });
}

function sanitizePublicMarkdownArtifactCopies(
  copies: NotebookExportPackageEntry[],
  includePrivate: boolean,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  privacyDecisions: readonly NotebookExportPrivacyDecision[],
  warnings: NotebookExportPlanWarning[],
): NotebookExportPackageEntry[] {
  return copies.filter((entry) => {
    if (!isNotebookExportMarkdownArtifact(entry.sourcePath ?? entry.packagePath, entry.mimeType)) return true;
    const sourceBytes = entry.bytes == null
      ? (typeof entry.content === "string" ? new TextEncoder().encode(entry.content) : undefined)
      : entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
    const sourcePath = entry.sourcePath ?? entry.packagePath;
    if (sourceBytes) {
      const reason = structuredMarkdownAttachmentReason(sourcePath, new TextDecoder().decode(sourceBytes));
      if (reason) {
        warnings.push({ code: "markdown-artifact-omitted", target: sourcePath, message: `Markdown attachment omitted: ${sourcePath}. ${reason}` });
        return false;
      }
    }
    if (includePrivate && sourceBytes) return true;
    if (!sourceBytes) {
      warnings.push({
        code: "markdown-artifact-omitted",
        message: `Markdown attachment omitted because its complete text was unavailable for safe sanitization: ${entry.sourcePath ?? entry.packagePath}.`,
        target: entry.sourcePath ?? entry.packagePath,
      });
      return false;
    }
    try {
      const projection = projectPublicNotebookExportMarkdownArtifact({
        sourcePath,
        content: typeof entry.content === "string" ? entry.content : undefined,
        bytes: sourceBytes,
        excludedPrivateReferences: privateReferences,
        privacyDecisions,
        privacyFieldPath: "artifact.content",
        resolveLinkpath,
      });
      entry.sourceChecksum = entry.sourceChecksum ?? sha256Bytes(sourceBytes);
      entry.bytes = projection.bytes;
      entry.content = projection.content;
      return true;
    } catch {
      warnings.push({
        code: "markdown-artifact-omitted",
        message: `Markdown attachment omitted because it could not be sanitized safely: ${sourcePath}.`,
        target: sourcePath,
      });
      return false;
    }
  });
}

function buildManifestRows(
  metadataEntry: NotebookExportPackageEntry,
  noteCopies: NotebookExportPackageEntry[],
  operationReportCopies: NotebookExportPackageEntry[],
  artifactCopies: NotebookExportPackageEntry[],
  cslEntry?: NotebookExportPackageEntry,
  pandocEntry?: NotebookExportPackageEntry,
  readmeEntry?: NotebookExportPackageEntry,
  documentEntry?: NotebookExportPackageEntry,
  filterEntry?: NotebookExportPackageEntry,
): NotebookExportPackageEntry[] {
  const rows = [metadataEntry, ...noteCopies, ...operationReportCopies, ...artifactCopies];
  if (cslEntry) rows.push(cslEntry);
  if (pandocEntry) rows.push(pandocEntry);
  if (readmeEntry) rows.push(readmeEntry);
  if (documentEntry) rows.push(documentEntry);
  if (filterEntry) rows.push(filterEntry);
  return rows;
}

/** Transform decoded JSON values before serialization, never JSON escape text. */
function mapJsonStringValues(value: unknown, transform: (text: string) => string): unknown {
  if (typeof value === "string") return transform(value);
  if (Array.isArray(value)) return value.map(child => mapJsonStringValues(child, transform));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mapJsonStringValues(child, transform)]));
  return value;
}

/** Remove logical-title credentials before display or portable normalization. */
function credentialSafePackagePlan(plan: NotebookExportPlan, folder?: string): NotebookExportPlan {
  const replacements = new Map<string, string>();
  for (const value of [plan.root.title, ...plan.researchObjects.map(object => object.title), ...plan.manifestEntries.map(entry => entry.name), folder ?? ""]) {
    const clean = redactCredentialUrls(value);
    if (clean === value) continue;
    replacements.set(value, clean);
    // The upstream crate builder has already normalized its root name/IDs.
    // Replace the whole logical value, never a bare credential substring.
    replacements.set(sanitizePortablePathSegment(value), sanitizePortablePathSegment(clean));
    replacements.set(portableIdentityKey(value), portableIdentityKey(clean));
    // Research-object fragment IDs preserve case (unlike identity keys).
    const fragment = (text: string): string => text.replace(/\s+/g, " ").trim()
      .replace(/[\\/]+/g, "-").replace(/\.\.+/g, "-")
      .replace(/[^A-Za-z0-9._~-]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
    replacements.set(fragment(value), fragment(clean));
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(plan.roCrateMetadataJson);
  } catch {
    throw new Error("RO-Crate metadata is not valid JSON; refresh the export.");
  }
  const redactValue = (text: string): string => {
    for (const [original, clean] of replacements) text = text.split(original).join(clean);
    return redactCredentialUrlValue(text);
  };
  return {
    ...plan,
    root: { ...plan.root, title: redactCredentialUrls(plan.root.title) },
    researchObjects: plan.researchObjects.map(object => ({ ...object, title: redactCredentialUrls(object.title) })),
    manifestEntries: plan.manifestEntries.map(entry => ({ ...entry, name: redactCredentialUrls(entry.name) })),
    roCrateMetadataJson: stableJson(mapJsonStringValues(metadata, redactValue)),
  };
}

/** No cleanup follows this boundary: a hit refuses all package writes. */
function assertPackageCredentialsAbsent(entries: readonly NotebookExportPackageEntry[], pandocFriendly: boolean): void {
  const containsCredential = (text: string): boolean => {
    // Inspect original URL token boundaries too: decoding an encoded space
    // must not hide a later authentication parameter in the same URL.
    if (redactCredentialUrls(text) !== text) return true;
    text = decodeCredentialUrlText(text);
    if (redactCredentialUrls(text) !== text) return true;
    // Portable path components collapse URL delimiters to underscores. Reuse
    // the URL redactor's key policy on assignments in those normalized URLs.
    for (const match of text.matchAll(/(?:[a-z][a-z0-9+.-]*_+|_)[^\s"'<>`\\{}[\]]+/gi)) {
      const candidate = match[0];
      if (!/[a-z0-9-]\.[a-z]/i.test(candidate)) continue;
      // Userinfo only after a normalized scheme: jane_doe@example.com is an address.
      if (/(?:https?|s?ftps?|wss?|ssh|git|s3|gs)_+[^@\s]*@/i.test(candidate)) return true;
      for (const assignment of candidate.matchAll(/(?:^|_)([^=;&?#/]+)=([^;&?#/]*)/g)) {
        const parts = assignment[1].split("_");
        for (let index = 0; index < parts.length; index++) {
          const key = parts.slice(index).join("_");
          const url = `https://credential-check.invalid/?${encodeURIComponent(key)}=${encodeURIComponent(assignment[2])}`;
          if (redactCredentialUrls(url) !== url) return true;
        }
      }
    }
    return false;
  };
  const containsJsonCredential = (value: unknown): boolean => {
    if (typeof value === "string") return redactCredentialUrlValue(value) !== value || containsCredential(value);
    if (Array.isArray(value)) return value.some(containsJsonCredential);
    return Boolean(value && typeof value === "object" && Object.values(value).some(containsJsonCredential));
  };
  const containsPayloadCredential = (bytes: Uint8Array): boolean => {
    const text = new TextDecoder().decode(bytes);
    if (containsCredential(text)) return true;
    // JSON readers undo escapes before URL parsing. Check nested string values
    // in every JSON member, including opaque sidecars supplied as bytes.
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { return false; }
    return containsJsonCredential(value);
  };
  for (const entry of entries) {
    const bytes = getNotebookExportEntryBytes(entry, pandocFriendly);
    if (containsCredential(entry.packagePath) || (bytes && containsPayloadCredential(bytes))) {
      // Do not echo the unsafe path or credential in the error.
      throw new Error("Export blocked: a package member still contains credentials; remove them and refresh the export.");
    }
  }
}

interface DocumentReviewMapping {
  copies: NotebookExportPackageEntry[];
  markers: Array<{ start: string; end: string; decision: NotebookExportPrivacyDecision }>;
}

/** Seed only reviewed source coordinates, never every occurrence of a phrase. */
function mapReviewedDocumentNotes(
  copies: NotebookExportPackageEntry[],
  decisions: readonly NotebookExportPrivacyDecision[],
  occurrences: NotebookExportPlan["plainTextOccurrences"],
  pandocFriendly = true,
): DocumentReviewMapping | undefined {
  if (!decisions.some(decision => decision.kind === "note-text" && decision.fieldPath === "content" && decision.decision !== "withhold")) return undefined;
  const markers: DocumentReviewMapping["markers"] = [];
  const mapped = copies.map(copy => {
    const bytes = getNotebookExportEntryBytes(copy, pandocFriendly);
    if (!bytes) return { ...copy };
    let content = new TextDecoder().decode(bytes);
    const source = content;
    const ranges: Array<{ from: number; to: number; start: string; end: string }> = [];
    const starts = [0];
    for (let index = 0; index < source.length; index++) if (source[index] === "\n") starts.push(index + 1);
    for (const decision of decisions) {
      if (decision.sourcePath !== copy.sourcePath || decision.kind !== "note-text"
        || decision.decision === "withhold" || decision.fieldPath !== "content"
        || decision.startColumn === undefined || decision.endColumn === undefined) continue;
      const lineStart = starts[decision.line - 1];
      if (lineStart === undefined) continue;
      // Earlier withheld matches on this same source line shrink to the
      // projection's literal "withheld"; preserve the selected occurrence's
      // columns instead of searching for another copy of its text.
      let shift = 0;
      for (const occurrence of occurrences) {
        if (occurrence.sourcePath !== decision.sourcePath || occurrence.line !== decision.line
          || occurrence.fieldPath !== decision.fieldPath || occurrence.kind !== decision.kind
          || occurrence.startColumn === undefined || occurrence.endColumn === undefined
          || occurrence.endColumn > decision.startColumn) continue;
        const choice = decisions.find(candidate => notebookExportPrivacyDecisionKey(candidate) === notebookExportPrivacyDecisionKey(occurrence));
        if (!choice || choice.decision === "withhold") shift += "withheld".length - (occurrence.endColumn - occurrence.startColumn);
      }
      const from = lineStart + decision.startColumn + shift;
      const to = lineStart + decision.endColumn + shift;
      if (source.slice(from, to).normalize("NFC").toLowerCase() !== decision.matchedText.normalize("NFC").toLowerCase()) continue;
      if (ranges.some(range => from < range.to && to > range.from)) continue;
      // Private-use characters survive Markdown transforms but are excluded
      // from generated heading identifiers. They exist only in a shadow copy.
      const token = markers.length.toString(16).split("").map(char => String.fromCharCode(0xe010 + parseInt(char, 16))).join("");
      const start = `\uE000${token}\uE001`, end = `\uE002${token}\uE003`;
      markers.push({ start, end, decision });
      ranges.push({ from, to, start, end });
    }
    for (const range of ranges.sort((a, b) => b.from - a.from)) content = content.slice(0, range.from) + range.start + content.slice(range.from, range.to) + range.end + content.slice(range.to);
    return { ...copy, content, bytes: new TextEncoder().encode(content) };
  });
  if (!markers.length) return undefined;
  for (const copy of copies) {
    const text = new TextDecoder().decode(getNotebookExportEntryBytes(copy, pandocFriendly));
    if (markers.some(marker => text.includes(marker.start) || text.includes(marker.end))) throw new Error("Public export blocked: review mapping is ambiguous; refresh the export.");
  }
  return { copies: mapped, markers };
}

function remapDocumentReview(
  mapping: DocumentReviewMapping,
  plan: NotebookExportPlan,
  folder: string,
  artifacts: NotebookExportPackageEntry[],
  documentPath: string,
  emitted: string,
  siunitxLoaded = false,
): NotebookExportPrivacyDecision[] {
  for (const copy of mapping.copies) {
    const projection = projectNotebookExportCredentialUrls({ sourcePath: copy.sourcePath ?? copy.packagePath, content: copy.content });
    copy.content = projection.content;
    copy.bytes = projection.bytes;
  }
  let shadow = projectNotebookExportCredentialUrls({ sourcePath: documentPath,
    content: buildCompleteProjectDocument(plan, folder, mapping.copies, artifacts),
  }).content ?? "";
  shadow = dropPandocKeyValueAttributes(sanitizePandocMath(shadow, siunitxLoaded).markdown);
  return remapMarkedReview(mapping, documentPath, emitted, shadow);
}

function remapMarkedReview(
  mapping: DocumentReviewMapping, sourcePath: string, emitted: string, shadow: string,
): NotebookExportPrivacyDecision[] {
  const decisions: NotebookExportPrivacyDecision[] = [];
  // Restore markers in document order, computing coordinates after every
  // removal. One source approval authorizes exactly one generated occurrence.
  const ordered = [...mapping.markers].sort((a, b) => shadow.indexOf(a.start) - shadow.indexOf(b.start));
  for (const marker of ordered) {
    const from = shadow.indexOf(marker.start);
    if (from < 0) continue; // E.g. frontmatter removed from the reading copy.
    const end = shadow.indexOf(marker.end, from + marker.start.length);
    if (end < 0 || shadow.indexOf(marker.start, from + marker.start.length) >= 0) return [];
    const text = shadow.slice(from + marker.start.length, end);
    const prefix = shadow.slice(0, from);
    decisions.push({ ...marker.decision, sourcePath, line: prefix.split("\n").length,
      startColumn: from - (prefix.lastIndexOf("\n") + 1), endColumn: from - (prefix.lastIndexOf("\n") + 1) + text.length, matchedText: text });
    shadow = prefix + text + shadow.slice(end + marker.end.length);
  }
  // A marker must never change link/heading parsing or approve text introduced
  // by another transform. An unequal reconstruction grants no approvals.
  return shadow === emitted ? decisions : [];
}

/** A derived reading copy; identities and bytes come exclusively from the package. */
function buildCompleteProjectDocument(
  plan: NotebookExportPlan,
  folder: string,
  notes: NotebookExportPackageEntry[],
  artifacts: NotebookExportPackageEntry[],
): string {
  const label = (text: string): string => (projectNotebookExportCredentialUrls({ sourcePath: "recipient-document.md", content: text }).content ?? "")
    .replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#!|]/g, "\\$&");
  const relative = (entry: NotebookExportPackageEntry): string => packageRelativeCopyPath(entry.packagePath, folder);
  const compare = (a: NotebookExportPackageEntry, b: NotebookExportPackageEntry): number => relative(a) < relative(b) ? -1 : relative(a) > relative(b) ? 1 : 0;
  const rootSource = plan.manifestEntries.find(entry => entry.kind === "research-object" || entry.kind === "operation-report")?.sourcePath;
  const ordered = [...notes].sort((a, b) => Number(b.sourcePath === rootSource) - Number(a.sourcePath === rootSource) || compare(a, b));
  const noteIndex = buildNoteIndex([...notes, ...artifacts], folder);
  const sectionByPath = new Map<string, { anchor: string; headings: Map<string, string>; body: string }>();
  const identifier = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}_\-.\s]/gu, "").replace(/\s+/g, "-").replace(/^[^\p{L}]*/u, "") || "section";

  for (const entry of ordered) {
    const anchor = `note-${sha256Text(relative(entry))}`;
    // Only the writer's emitted payload is authoritative here. In particular,
    // copy.bytes may still contain pre-Pandoc text and must not take priority.
    const bytes = getNotebookExportEntryBytes(entry, true);
    const emitted = bytes ? new TextDecoder().decode(bytes) : "No readable note content was captured.\n";
    const body = splitYamlFrontmatter(emitted)?.body ?? emitted;
    const headings = new Map<string, string>();
    const usedIds = new Set<string>();
    const normalized = rewriteOutsideFencedBlocks(body, chunk => neutralizePandocBodyMetadata(chunk
      .replace(/^([^\r\n]+)\r?\n(={3,}|-{3,})[ \t]*$/gm, (_, text: string, underline: string) => `${underline[0] === "=" ? "#" : "##"} ${text}`)));
    // Each note is level 2; its shallowest real heading starts at level 3.
    // Scan outside code so an example heading cannot change the outline.
    let topLevel = 6;
    rewriteOutsideFencedBlocks(normalized, chunk => {
      for (const match of chunk.matchAll(/^[ \t]{0,3}(#{1,6})[ \t]+[^\r\n]+$/gm)) {
        topLevel = Math.min(topLevel, match[1].length);
      }
      return chunk;
    });
    const headed = rewriteOutsideFencedBlocks(normalized, (chunk, restore) => chunk
      .replace(/^[ \t]{0,3}(#{1,6})[ \t]+([^\r\n]+)$/gm, (_, hashes: string, text: string) => {
        const attributes = text.match(/\s+\{([^}]+)\}\s*$/);
        const explicit = attributes?.[1].match(/(?:^|\s)#([^\s]+)/)?.[1];
        const title = (attributes ? text.slice(0, attributes.index) : text).replace(/[ \t]+#+[ \t]*$/, "");
        const base = explicit ?? identifier(restore(title));
        let id = base;
        for (let suffix = 1; usedIds.has(id); suffix++) id = `${base}-${suffix}`;
        usedIds.add(id);
        const scoped = `${anchor}-${id}`;
        if (!headings.has(base)) headings.set(base, scoped);
        headings.set(id, scoped);
        const otherAttributes = attributes?.[1].replace(/(?:^|\s)#[^\s]+/, "").trim();
        return `${"#".repeat(Math.min(6, hashes.length - topLevel + 3))} ${title} {#${scoped}${otherAttributes ? ` ${otherAttributes}` : ""}}`;
      }));
    sectionByPath.set(relative(entry), { anchor, headings, body: headed });
  }

  const collapse = (path: string): string => {
    const parts: string[] = [];
    for (const part of path.split("/")) {
      if (part === "..") { if (!parts.length) return ""; parts.pop(); }
      else if (part && part !== ".") parts.push(part);
    }
    return parts.join("/");
  };
  const allocatedPaths = new Set([...notes, ...artifacts].map(relative));
  const lines = [`# ${label(plan.root.title)}`, "", "Included research notes and evidence. Interactive maps and traces require MolBio; evidence files remain separate attachments.", ""];
  for (const entry of ordered) {
    const path = relative(entry);
    const section = sectionByPath.get(path)!;
    const body = mapNotebookExportNoteLinks(section.body, (target, text, embedded) => {
      // Kept images already name package-root files.
      if (embedded || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return undefined;
      const hashAt = target.indexOf("#");
      let linkPath = hashAt < 0 ? target : target.slice(0, hashAt);
      let fragment = hashAt < 0 ? "" : target.slice(hashAt + 1);
      try { linkPath = decodeURIComponent(linkPath); fragment = decodeURIComponent(fragment); } catch { /* Keep invalid escapes unresolved. */ }
      const local = collapse([...path.split("/").slice(0, -1), linkPath].join("/"));
      const destination = !linkPath ? path
        : allocatedPaths.has(local) ? local
        : resolveIndexedPandocTarget(linkPath, noteIndex);
      if (!destination) return undefined;
      const note = sectionByPath.get(destination);
      if (note) {
        const anchor = fragment ? note.headings.get(fragment) ?? note.headings.get(identifier(fragment)) ?? note.anchor : note.anchor;
        return `[${text}](#${anchor})`;
      }
      return `[${text}](${encodeForLink(destination)}${fragment ? `#${fragment}` : ""})`;
    });
    lines.push(`## ${label(entry.name)} {#${section.anchor}}`, "", `Package note: [${label(path)}](${encodeForLink(path)}).`, "", body.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, ""), "");
  }
  lines.push("## Evidence files", "");
  for (const entry of [...artifacts].sort(compare)) {
    const bytes = getNotebookExportEntryBytes(entry, true);
    lines.push(`- [${label(entry.name)}](${encodeForLink(relative(entry))}) — ${label(entry.mimeType ?? "attached evidence")}${bytes ? `; ${bytes.byteLength} bytes` : ""}; SHA-256: ${entry.packageChecksum ?? "unavailable"}.`);
  }
  if (!artifacts.length) lines.push("No attached evidence files are included.");
  lines.push("");
  return lines.join("\n");
}

function buildRecipientReadme(
  plan: NotebookExportPlan,
  folder: string,
  metadataPath: string,
  manifestPath: string,
  notes: NotebookExportPackageEntry[],
  artifacts: NotebookExportPackageEntry[],
  warnings: readonly NotebookExportPlanWarning[] = plan.warnings,
  pandoc?: { entryPath: string; defaultsPath: string; referencesPath: string; filterPath: string },
  includePrivate = false,
  privateReferences: readonly NotebookExportPrivateReference[] = [],
): string {
  const label = (text: string): string => (projectNotebookExportCredentialUrls({ sourcePath: "recipient-document.md", content: text }).content ?? "")
    .replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#!|]/g, "\\$&");
  const link = (text: string, path: string): string => `[${label(text)}](${encodeForLink(packageRelativeCopyPath(path, folder)).replace(/[()]/g, char => char === "(" ? "%28" : "%29")})`;
  const rootSource = plan.manifestEntries.find(entry => entry.kind === "research-object" || entry.kind === "operation-report")?.sourcePath;
  const root = notes.find(entry => entry.sourcePath === rootSource);
  const genBank = artifacts.find(entry => /\.(?:gb|gbk|gbff|genbank)$/i.test(entry.packagePath));
  // Private omissions disclose a count, never their names or reasons.
  const omitted = plan.filesLeftOut ?? [];
  let privateCount = 0;
  const leftOut = omitted.flatMap(file => {
    const path = decodeCredentialUrlText(file.path);
    if (file.private === true || isAgentLedgerPath(path.split(/[#^]/, 1)[0], "ledger") || matchesPrivateReference(path, privateReferences)) {
      privateCount++;
      return [];
    }
    return [{
      path: includePrivate ? file.path : projectNotebookExportPrivacyText(file.path, "README.md", "left-out", privateReferences),
      reason: includePrivate ? file.reason : projectNotebookExportPrivacyText(file.reason, "README.md", "left-out-reason", privateReferences),
    }];
  });
  // Bases withheld from a sequence: field ship as N; the plan
  // counts only those, never an N the note already had.
  const maskedBy = new Map(plan.manifestEntries.map(entry => [entry.sourcePath, entry.maskedBases]));
  const masked = notes.flatMap(entry => {
    const n = maskedBy.get(entry.sourcePath) ?? 0;
    return n ? [`- \`${packageRelativeCopyPath(entry.packagePath, folder)}\`: ${n.toLocaleString("en-US")} ${n === 1 ? "base reads N because it matches" : "bases read N because they match"} a note that was not shared; the length is kept so the file opens.`] : [];
  });
  const lines = [
    `# ${label(plan.root.title)}`,
    "",
    "Research notes and evidence. Read this README in Obsidian or a Markdown viewer; MolBio is optional.",
    "Activity logs are not included.",
    "",
    ...(root ? [`Start with ${link(root.name, root.packagePath)}.`, ""] : []),
    "Keep folders together. Open the package folder as an Obsidian vault to resolve original vault links. Interactive maps, traces and review controls require MolBio. A saved record does not imply scientific approval.",
    "",
    "## Notes",
    "",
    ...notes.map(entry => `- ${link(entry.name, entry.packagePath)}${entry.genBankStatus ? ` — GenBank skipped: ${entry.genBankStatus}.` : ""}`),
    "",
    "## Evidence files",
    "",
    ...(artifacts.length ? artifacts.map(entry => `- ${link(entry.name, entry.packagePath)}`) : ["No attached evidence files are included."]),
    "",
    ...(genBank ? [`To see a plasmid map, open its GenBank file under ${label(packageRelativeCopyPath(genBank.packagePath, folder).split("/").slice(0, -1).join("/") || ".")} in MolBio or any GenBank-compatible viewer.`, ""] : []),
    ...(omitted.length || masked.length ? ["## Left out", "",
      ...(privateCount ? [`${privateCount} private file${privateCount === 1 ? "" : "s"} left out.`, ""] : []),
      ...leftOut.map(file => `- ${label(file.path)}: ${label(file.reason)}.`), ...masked, ""] : []),
    ...(pandoc ? [
      "## Render with Pandoc",
      "",
      `\`${basename(pandoc.defaultsPath)}\` contains Pandoc defaults; \`${basename(pandoc.referencesPath)}\` contains CSL JSON citation data.`,
      `The defaults run \`${basename(pandoc.filterPath)}\`, a Pandoc Lua filter that shows any equation outside the math allowlist as code. Read it before you render.`,
      "",
      `${link("Complete project", pandoc.entryPath)} contains the included note bodies, citations and evidence descriptions in reading order.`,
      "",
      "Rendering needs Pandoc 3.12.1 or newer. PDF also needs LuaLaTeX from TeX Live 2025 or newer.",
      `The defaults tag the PDF for PDF/UA-2 and keep figures in reading order. Check the title and language in \`${basename(pandoc.defaultsPath)}\` before you render.`,
      "Equations render; TeX outside the math allowlist appears as written.",
      "",
      ...warnings.filter(warning => warning.code === "note-embed-linked").flatMap(warning => [
        label(includePrivate ? warning.message : projectNotebookExportPrivacyText(warning.message, "README.md", "note-embed", privateReferences)), ""]),
      "Run these commands from the package folder; outputs are saved one folder above it:",
      "",
      "```sh",
      `pandoc ${basename(pandoc.entryPath)} --defaults ${basename(pandoc.defaultsPath)} --to docx -o ../report.docx`,
      `pandoc ${basename(pandoc.entryPath)} --defaults ${basename(pandoc.defaultsPath)} --to latex --pdf-engine=lualatex -o ../report.pdf`,
      "```",
      "",
      `To render one note as PDF with line breaks in long code, run \`pandoc "path/to/note.md" --lua-filter ${basename(pandoc.filterPath)} --pdf-engine=lualatex -o ../note.pdf\` from the package folder, replacing \`path/to/note.md\` with the note’s path.`,
      "",
      "To check the PDF, validate it with veraPDF's PDF/UA-2 profile, then review its reading order, headings, tables, figure alt text and links.",
      "",
    ] : []),
    "## Package verification",
    "",
    `${link("Manifest", manifestPath)} lists file checksums. Original source hashes may differ after privacy redaction or Pandoc conversion. ${link("RO-Crate metadata", metadataPath)} describes the research objects and evidence.`,
    "",
    ...(warnings.length ? [`The export reported ${warnings.length} warning${warnings.length === 1 ? "" : "s"}; some referenced material may be unavailable. Review the included records before relying on a complete history.`, ""] : []),
    "Save rendered documents and later edits outside this package to preserve its checksums.",
    "",
  ];
  return lines.join("\n");
}

function manifestRowsToTsv(
  entries: NotebookExportPackageEntry[],
  decisions: readonly NotebookExportPrivacyDecision[],
  pandocFriendly: boolean,
): string {
  const rows = [
    MANIFEST_COLUMNS,
    ...entries.map((entry) => [
      entry.kind,
      manifestSourcePath(entry.emittedSourcePath ?? entry.sourcePath),
      entry.packagePath,
      entry.name,
      entry.packageChecksum ?? entry.emittedChecksum ?? entry.checksum ?? "",
      entry.sourceChecksum ?? "",
      entry.revision ?? "",
      // Keep only decisions whose reviewed text is still in the emitted file,
      // then record the choice without the matched text itself.
      JSON.stringify(emittedPrivacyDecisions(entry, decisions, pandocFriendly)
        .map((decision) => ({
          line: decision.line,
          kind: decision.kind,
          fieldPath: decision.fieldPath,
          decision: decision.decision,
        }))),
      entry.genBankStatus ?? "",
    ]),
  ];
  return `${rows.map((row) => row.map(tsvCell).join("\t")).join("\n")}\n`;
}

/**
 * The manifest records a review decision only while its reviewed text is still
 * in the emitted file. Text removed with a hidden region (for example the
 * cloning-provenance block) must not reappear in public package metadata.
 */
function emittedPrivacyDecisions(
  entry: NotebookExportPackageEntry,
  decisions: readonly NotebookExportPrivacyDecision[],
  pandocFriendly: boolean,
): NotebookExportPrivacyDecision[] {
  const forEntry = decisions.filter((decision) => decision.sourcePath === entry.sourcePath);
  if (forEntry.length === 0) return forEntry;
  const bytes = getNotebookExportEntryBytes(entry, pandocFriendly);
  if (!bytes) return [];
  const squash = (text: string) => text.replace(/\s+/g, "").toLocaleLowerCase("en-US");
  const emitted = squash(new TextDecoder().decode(bytes));
  return forEntry.filter((decision) => emitted.includes(squash(decision.matchedText)));
}

interface PackageChecksumOptions {
  pandocFriendly: boolean;
  sourceChecksum?: string;
}

/** Fill the exact emitted checksum while preserving the captured source hash. */
function hydratePackageEntryChecksums(entry: NotebookExportPackageEntry, options: PackageChecksumOptions): void {
  // A source hydration boundary may deliberately redact private metadata from
  // a public note copy. In that case `entry.bytes` are emitted bytes, while
  // `entry.sourceChecksum` is the authoritative pre-redaction source hash.
  // Pure plans without that explicit field still derive the source hash from
  // their captured bytes rather than trusting the legacy checksum field.
  const sourceChecksum = entry.sourceChecksum
    ?? options.sourceChecksum
    ?? (entry.bytes != null ? sha256Bytes(entry.bytes) : entry.checksum);
  if (sourceChecksum) entry.sourceChecksum = sourceChecksum;
  // Derive the manifest checksum from the same exact payload that the
  // verifier and materializer use. This keeps source bytes (including a BOM)
  // separate from Pandoc text bytes without relying on lossy string equality.
  const emittedBytes = getNotebookExportEntryBytes(entry, options.pandocFriendly);
  if (emittedBytes) {
    entry.packageChecksum = sha256Bytes(emittedBytes);
    entry.emittedChecksum = entry.packageChecksum;
    return;
  }
  // A pure planner may receive a source checksum without source bytes. Keep
  // it as a conservative expected checksum for compatibility; materializers
  // with authoritative bytes still verify the actual emitted hash.
  entry.packageChecksum = sourceChecksum;
  entry.emittedChecksum = sourceChecksum;
}

function isNoteCopy(entry: NotebookExportPackageEntry): boolean {
  return entry.kind === "research-object" || entry.kind === "operation-report";
}

function sha256Bytes(bytes: ArrayBuffer | Uint8Array): string {
  return sha256HexFromBytes(bytes);
}

function sha256Text(content: string): string {
  return sha256Bytes(new TextEncoder().encode(content));
}

function tsvCell(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ").trim();
}

function uniquifyPath(path: string, used: Set<string>): string {
  const keyForPath = (value: string): string => portableIdentityKey(value);
  if (!used.has(keyForPath(path))) {
    used.add(keyForPath(path));
    return path;
  }
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  const hasExt = dot > slash;
  const stem = hasExt ? path.slice(0, dot) : path;
  const ext = hasExt ? path.slice(dot) : "";
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(keyForPath(candidate))) {
      used.add(keyForPath(candidate));
      return candidate;
    }
  }
  const candidate = `${stem}-${Date.now()}${ext}`;
  used.add(keyForPath(candidate));
  return candidate;
}

function sanitizeRelativePath(value: string): string {
  value = redactCredentialUrls(value);
  const normalized = normalizePath(value);
  const packageScoped = isLocalAbsolutePath(value, normalized) ? basename(normalized) : normalized;
  return packageScoped
    .split("/")
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map(safePathSegment)
    .filter(Boolean)
    .join("/");
}

function safePathSegment(value: string): string {
  return sanitizePortablePathSegment(redactCredentialUrls(value), { maxLength: MAX_PACKAGE_SEGMENT_LENGTH });
}

function truncatePathLeaf(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const dot = value.lastIndexOf(".");
  const extension = dot > 0 && dot < value.length - 1 ? value.slice(dot) : "";
  const stemLength = Math.max(1, maxLength - extension.length);
  return `${value.slice(0, stemLength)}${extension}`.slice(0, maxLength);
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function sanitizePackageFolder(value: string): string {
  value = redactCredentialUrls(value);
  const normalized = normalizePath(value);
  const packageScoped = isLocalAbsolutePath(value, normalized) ? basename(normalized) : normalized;
  return sanitizeRelativePath(packageScoped) || "notebook-export";
}

function isLocalAbsolutePath(rawValue: string, normalizedValue: string): boolean {
  const raw = String(rawValue ?? "").trim().replace(/\\/g, "/");
  return (
    raw.startsWith("/")
    || raw.startsWith("~/")
    || /^[A-Za-z]:\//.test(raw)
    || raw.startsWith("//")
    || /^(Users|home)\/[^/]+\//.test(normalizedValue)
    || /^[a-z][a-z0-9+.-]*:/i.test(raw)
  );
}

function manifestSourcePath(sourcePath: string | undefined): string {
  if (!sourcePath) return "";
  const normalized = normalizePath(sourcePath);
  return isLocalAbsolutePath(sourcePath, normalized) ? basename(normalized) : sourcePath;
}

function basename(path: string): string {
  return normalizePath(path).split("/").pop() || path;
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Rebind artifact JSON-LD identifiers after final package path allocation. */
function rewriteRoCrateArtifactIds(
  metadataJson: string,
  artifacts: readonly { path?: string; filename?: string; name: string }[],
  artifactCopies: readonly NotebookExportPackageEntry[],
  packageFolder: string,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson);
  } catch (error) {
    throw new Error(
      `RO-Crate metadata is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("RO-Crate metadata must be a JSON object.");
  }
  const graph = (parsed as { [key: string]: unknown })["@graph"];
  if (!Array.isArray(graph)) throw new Error("RO-Crate metadata is missing an @graph array.");

  const fileLike = graph.filter((node): node is Record<string, unknown> => {
    if (!node || typeof node !== "object") return false;
    const type = (node as Record<string, unknown>)["@type"];
    return type === "File" || type === "ScholarlyArticle";
  });
  const fallbackNodes = fileLike.slice(Math.max(0, fileLike.length - artifacts.length));
  const usedNodes = new Set<Record<string, unknown>>();
  const idRemap = new Map<string, string>();
  const removedIds = new Set<string>();
  const generatedGels = artifactCopies.filter(copy => !copy.sourcePath && copy.generatedFrom && /^(?:image\/svg\+xml|application\/pdf)$/.test(copy.mimeType ?? ""));
  for (const copy of generatedGels) {
    const id = packageRelativeCopyPath(copy.packagePath, packageFolder);
    graph.push({ "@id": id, "@type": "File", name: copy.name, encodingFormat: copy.mimeType,
      sha256: copy.packageChecksum ?? copy.checksum, contentSize: byteLength(copy.bytes!) });
    const root = graph.find(node => node?.["@id"] === "./");
    if (root) root.hasPart = [...(Array.isArray(root.hasPart) ? root.hasPart : []), { "@id": id }];
  }
  for (const [index, artifact] of artifacts.entries()) {
    const source = normalizePath(artifact.path ?? artifact.filename ?? artifact.name);
    const candidates = fileLike
      .filter((candidate) => !usedNodes.has(candidate))
      .map((candidate) => ({ candidate, score: artifactNodeMatchScore(candidate, artifact, source) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    // `plan.artifacts` carry projected paths, so bind by the projected name.
    const copy = artifactCopies.find((candidate) => normalizePath(candidate.emittedSourcePath ?? candidate.sourcePath ?? "") === source);
    const node = candidates[0]?.candidate ?? (copy ? fallbackNodes.find((candidate) => !usedNodes.has(candidate)) : undefined);
    if (!node) continue;
    usedNodes.add(node);
    const oldId = typeof node["@id"] === "string" ? node["@id"] : "";
    if (!copy) {
      if (oldId) removedIds.add(oldId);
      continue;
    }
    const finalId = packageRelativeCopyPath(copy.packagePath, packageFolder);
    if (!oldId || !finalId) continue;
    idRemap.set(oldId, finalId);
    node["@id"] = finalId;
    // RO-Crate `sha256` describes the file represented by the emitted
    // package.  A transformed note is not an artifact, but binary/text
    // artifact copies can be collision-suffixed and their checksum must
    // remain aligned with the exact destination bytes.
    if (copy.packageChecksum ?? copy.emittedChecksum ?? copy.checksum) {
      node.sha256 = copy.packageChecksum ?? copy.emittedChecksum ?? copy.checksum;
    }
    if (copy.bytes != null) node.contentSize = byteLength(copy.bytes);
  }
  if (removedIds.size > 0) {
    const crate = parsed as { [key: string]: unknown; "@graph": unknown[] };
    crate["@graph"] = crate["@graph"].filter((node) => (
      !node || typeof node !== "object" || Array.isArray(node)
      || !removedIds.has(String((node as Record<string, unknown>)["@id"] ?? ""))
    ));
    const removeReferences = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(removeReferences).filter((entry) => entry !== null);
      }
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      if (typeof record["@id"] === "string" && removedIds.has(record["@id"])) return null;
      for (const [key, child] of Object.entries(record)) record[key] = removeReferences(child);
      return record;
    };
    parsed = removeReferences(parsed);
  }
  if (idRemap.size === 0) return removedIds.size > 0 || generatedGels.length > 0 ? stableJson(parsed) : metadataJson;

  // Update root `hasPart` references and any other nested @id references in
  // one pass. Do not touch unrelated scalar values that merely resemble an ID.
  const remapValue = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => remapValue(item));
    if (!value || typeof value !== "object") {
      return key === "@id" && typeof value === "string" ? idRemap.get(value) ?? value : value;
    }
    const object = value as Record<string, unknown>;
    for (const [childKey, child] of Object.entries(object)) object[childKey] = remapValue(child, childKey);
    return object;
  };
  remapValue(parsed);
  return stableJson(parsed);
}

function byteLength(value: ArrayBuffer | Uint8Array): number {
  return value instanceof Uint8Array ? value.byteLength : value.byteLength;
}

function artifactNodeMatchScore(
  node: Record<string, unknown>,
  artifact: { path?: string; filename?: string; name: string; checksum?: string; mimeType?: string; sizeBytes?: number },
  source: string,
): number {
  let score = 0;
  const nodeId = typeof node["@id"] === "string" ? normalizePath(node["@id"]) : "";
  const nodeName = typeof node.name === "string" ? node.name : "";
  const hasArtifactMetadata = node["@type"] === "File"
    || node.sha256 !== undefined
    || node.encodingFormat !== undefined
    || node.contentSize !== undefined;
  if (nodeId === source || nodeId.endsWith(`/${source}`)) score += 20;
  if (nodeName === artifact.name && hasArtifactMetadata) score += 4;
  if (artifact.checksum && node.sha256 === artifact.checksum) score += 10;
  if (artifact.mimeType && node.encodingFormat === artifact.mimeType) score += 5;
  if (artifact.sizeBytes !== undefined && node.contentSize === artifact.sizeBytes) score += 3;
  // A File node cannot be a research-object article, so it is safe to use as
  // a deterministic tie-breaker even when names/checksums are absent.
  if (node["@type"] === "File") score += 1;
  return score;
}

/** Visit actual note links (including table aliases and reference links),
 * leaving fenced examples untouched. Undefined preserves the original link. */
export function mapNotebookExportNoteLinks(
  source: string,
  replace: (target: string, label: string, embedded: boolean) => string | undefined,
  raw = false,
): string {
  const referenceKey = (label: string): string => label.trim().replace(/\s+/g, " ").toLowerCase();
  const references = new Map<string, string>();
  const definition = /^[ \t]{0,3}\[([^\]\r\n]+)\]:\s*(<[^>\r\n]+>|[^\s]+)[^\r\n]*(?:\r?\n|$)/gm;
  rewriteOutsideFencedBlocks(source, (chunk, restore) => {
    for (const match of (raw ? restore(chunk) : chunk).matchAll(definition)) {
      references.set(referenceKey(match[1]), match[2].replace(/^<|>$/g, ""));
    }
    return chunk;
  });
  return rewriteOutsideFencedBlocks(source, (chunk, restore) => {
    const text = chunk.replace(definition, (whole, label: string, target: string) => (
      replace(target.replace(/^<|>$/g, ""), label, false) === undefined ? whole : ""
    ));
    // One pass prevents rewritten labels from being treated as new links.
    const links = /!?\[\[([^\]]+)\]\]|!?\[/g;
    let result = "";
    let cursor = 0;
    for (let match = links.exec(text); match; match = links.exec(text)) {
      let target: string | undefined;
      let label: string;
      let end = links.lastIndex;
      if (match[1] !== undefined) {
        const parts = match[1].replace(/\\\|/g, "|").split("|");
        target = parts[0].trim();
        label = parts[1]?.trim() || basename(target.split("#")[0]).replace(/\.md$/i, "");
      } else {
        const start = end;
        let depth = 1;
        for (; end < text.length && depth; end++) {
          if (text[end] === "\\") end++;
          else if (text[end] === "[") depth++;
          else if (text[end] === "]") depth--;
        }
        if (depth) continue;
        label = text.slice(start, end - 1);
        const ref = /^\[([^\]]*)\]/.exec(text.slice(end));
        if (ref) { match[3] = ref[1]; end += ref[0].length; }
        if (text[end] === "(" && match[3] === undefined) {
          const parsed = parseInlineMarkdownDestination(text, end + 1);
          if (!parsed) continue;
          target = raw ? text.slice(parsed.destinationStart, parsed.destinationEnd) : parsed.destination;
          end = parsed.end;
        } else {
          target = references.get(referenceKey(match[3] || label));
        }
      }
      const replacement = target || raw ? replace(raw ? restore(target ?? "") : target ?? "", raw ? restore(label) : label, match[0].startsWith("!")) : undefined;
      if (raw && replacement === undefined && match[1] === undefined && !match[0].startsWith("!")) continue;
      result += text.slice(cursor, match.index) + (replacement ?? text.slice(match.index, end));
      cursor = end;
      links.lastIndex = end;
    }
    return result + text.slice(cursor);
  });
}

function digestGelPathKey(path: string): string {
  try { path = decodeURIComponent(path); } catch { /* Keep malformed escapes unresolved. */ }
  return normalizePath(path.replace(/^<|>$/g, "").split(/[?#]/)[0]).toLocaleLowerCase("en-US");
}

/** Read only the report copy's published facts, never its discarded JSON or PNG. */
function sharedDigestGel(copy: NotebookExportPackageEntry): { path: string; svg: string } | undefined {
  const captured = pickNoteBody(copy, new Map(), {});
  if (!captured?.includes("restriction-digest") || !captured.includes("## Gel")) return;
  const content = captured.replace(/\r\n?/g, "\n");
  const fm = parseSourceFrontmatter(content).frontmatter;
  if (!fm || isResearchFrontmatterPrivate(fm) || fm["molbio-operation"] !== "restriction-digest"
    || fm["molbio-operation-status"] !== "succeeded") return;
  const enzymes = fm["molbio-digest-enzymes"];
  if (!Array.isArray(enzymes) || !enzymes.length || !enzymes.every(name => typeof name === "string" && name.trim())) return;
  const suffix = ` · ${enzymes.join(" + ")} digest`;
  const title = content.match(/^# (.+)$/m)?.[1];
  if (!title?.endsWith(suffix)) return;
  const sourceName = title.slice(0, -suffix.length);
  const facts = content.match(/\((circular|linear), ([\d,]+) bp\) into (\d+) fragments?: ([^\n]+)/);
  const table = content.match(/^## Fragments\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];
  const gel = content.match(/^## Gel\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];
  if (!facts || !table || !gel) return;
  const fragmentLengths = [...table.matchAll(/^\| (\d+) \| ([\d,]+) \| /gm)].map((row, index) => (
    Number(row[1]) === index + 1 ? Number(row[2].replace(/,/g, "")) : NaN
  ));
  const sourceLength = Number(facts[2].replace(/,/g, ""));
  if (!fragmentLengths.length || fragmentLengths.length !== Number(facts[3])
    || !fragmentLengths.every(length => Number.isSafeInteger(length) && length > 0)
    || fragmentLengths.reduce((sum, length) => sum + length, 0) !== sourceLength) return;
  const summaryLengths = [...facts[4].matchAll(/([\d,]+) bp/g)].map(match => Number(match[1].replace(/,/g, "")));
  if (summaryLengths.length !== fragmentLengths.length || summaryLengths.some((length, index) => length !== fragmentLengths[index])) return;
  const paths = new Set<string>();
  mapNotebookExportNoteLinks(gel, (target, _label, embedded) => {
    if (embedded && /\.png$/i.test(target) && !portableSourcePathReason(target)) paths.add(target);
    return undefined;
  });
  if (paths.size !== 1) return;
  const methylationLabel = content.match(/^- Simulation mode: (.+)$/m)?.[1];
  // Redacted labels must not silently describe a different experiment.
  if ([sourceName, ...enzymes, methylationLabel ?? ""].some(label => /\bwithheld\b/i.test(label))) return;
  return { path: [...paths][0], svg: buildDigestGelExportSvg({
    sourceName, enzymeNames: enzymes, topology: facts[1] as "circular" | "linear", sourceLength,
    fragmentLengths, methylationLabel,
  }).svg };
}

/** A generated figure is evidence from the included report, not a transfer of
 * the raster it replaces. Its only source fence is that report's revision. */
function regenerateSharedDigestGels(
  copies: NotebookExportPackageEntry[],
  artifacts: NotebookExportPackageEntry[],
  folder: string,
  used: Set<string>,
  options: NotebookExportPackageOptions,
  reviewCopies: NotebookExportPackageEntry[] = [],
  excludedReports: ReadonlySet<string> = new Set(),
): Set<string> {
  const candidates = new Map<string, Array<{ copy: NotebookExportPackageEntry; path: string; svg: string }>>();
  for (const copy of copies) {
    const gel = sharedDigestGel(copy);
    if (!gel || !copy.sourcePath || !copy.revision || !isStrongSha256Revision(copy.revision)
      || excludedReports.has(copy.sourcePath)) continue;
    if (inspectAuthoritativeArtifactBytes({ path: "digest-gel.svg", bytes: new TextEncoder().encode(gel.svg) }).state !== "safe"
      || findNotebookExportPlainTextOccurrences(gel.svg, copy.sourcePath, options.knownPrivateReferences ?? [], "file-name").length) continue;
    // The normal text guard also checks XML-decoded labels and the exact SVG
    // bytes. A report's Include answer does not silently approve another file.
    try {
      assertNotebookExportProjectedPayloadsPublic([{ sourcePath: copy.sourcePath, content: gel.svg }], options.knownPrivateReferences ?? []);
    } catch { continue; }
    const key = digestGelPathKey(gel.path);
    const bucket = candidates.get(key) ?? [];
    bucket.push({ copy, ...gel });
    candidates.set(key, bucket);
  }
  const generated = new Map<string, NotebookExportPackageEntry>();
  // LaTeX cannot include SVG, so a Pandoc package also carries each gel as
  // PDF, drawn from the same SVG, and its copies embed the PDF.
  const figures = new Map<NotebookExportPackageEntry, NotebookExportPackageEntry>();
  for (const [key, bucket] of candidates) {
    const { copy, svg } = bucket[0];
    // A reused image path with conflicting reports has no single public gel.
    if (bucket.some(candidate => candidate.svg !== svg)) continue;
    const checksum = sha256Text(svg);
    const path = uniquifyPath(packagePath(folder, `Figures/digest-gel-${checksum.slice(0, 16)}.svg`), used);
    const entry: NotebookExportPackageEntry = {
      kind: "artifact", name: "Digest gel (SVG)", packagePath: path, mimeType: "image/svg+xml",
      content: svg, bytes: new TextEncoder().encode(svg), checksum,
      generatedFrom: { path: copy.sourcePath!, revision: copy.revision! },
    };
    artifacts.push(entry);
    generated.set(key, entry);
    if (options.pandocFriendly !== true) continue;
    const pdf = digestGelExportPdf(svg);
    const figure: NotebookExportPackageEntry = {
      kind: "artifact", name: "Digest gel (PDF)", packagePath: uniquifyPath(path.replace(/\.svg$/, ".pdf"), used), mimeType: "application/pdf",
      content: pdf, bytes: new TextEncoder().encode(pdf), checksum: sha256Text(pdf), generatedFrom: entry.generatedFrom,
    };
    artifacts.push(figure);
    figures.set(entry, figure);
  }
  if (!generated.size) return new Set();
  const fallbackResolve = createNotebookExportLinkpathResolver([...candidates.values()].flatMap(bucket => bucket.map(gel => gel.path)));
  const resolve: NotebookExportLinkpathResolver = (target, source) => options.resolveLinkpath?.(target, source) ?? fallbackResolve(target, source);
  const replaced = new Set(generated.keys());
  for (const copy of [...copies, ...reviewCopies]) {
    const original = pickNoteBody(copy, new Map(), {});
    if (!original) continue;
    const destination = (target: string): NotebookExportPackageEntry | undefined => {
      let path = target.split(/[?#]/)[0];
      try { path = decodeURIComponent(path); } catch { return; }
      const resolved = resolve(path, copy.sourcePath ?? copy.packagePath);
      const entry = generated.get(digestGelPathKey(resolved ?? path));
      if (entry) replaced.add(digestGelPathKey(target));
      return entry;
    };
    let rewritten = mapNotebookExportNoteLinks(original, (target, label, embedded) => {
      const entry = destination(target);
      if (!entry) return;
      const figure = embedded ? figures.get(entry) : undefined;
      const path = packageRelativeCopyPath((figure ?? entry).packagePath, folder);
      // Pandoc prints a sized embed's path as its caption; the PDF's own
      // size fits the page.
      const name = /^\d+(?:x\d+)?$/.test(label) ? figure ? "Digest gel" : label
        : /\.png$/i.test(label) ? "Digest gel" : label.replace(/\(PNG\)/g, figure ? "(PDF)" : "(SVG)");
      return `${embedded ? "!" : ""}[[${path}|${name}]]`;
    });
    // Hand-authored artifact mappings can use bare paths rather than wikilinks.
    const fm = parseSourceFrontmatter(rewritten).frontmatter;
    const rewriteValue = (value: unknown): unknown => {
      if (typeof value === "string") {
        const entry = destination(value);
        return entry ? packageRelativeCopyPath(entry.packagePath, folder) : value;
      }
      if (Array.isArray(value)) return value.map(rewriteValue);
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      const entry = typeof (record.path ?? record.href) === "string" ? destination(String(record.path ?? record.href)) : undefined;
      return Object.fromEntries(Object.entries(record).map(([key, child]) => [key,
        entry && /^(?:sha256|checksum)$/.test(key) ? entry.checksum
          : entry && /^(?:mime|mimeType)$/.test(key) ? entry.mimeType
          : entry && /^(?:name|label)$/.test(key) ? entry.name : rewriteValue(child),
      ]));
    };
    if (fm) for (const key of ["artifacts", "molbio-artifacts"]) {
      const value = rewriteValue(fm[key]);
      if (JSON.stringify(value) !== JSON.stringify(fm[key])) rewritten = mutateSourceFrontmatter(rewritten, fm => { fm[key] = value; });
    }
    if (rewritten === original) continue;
    rewritten = rewritten.split("\n").map(line => {
      const entry = [...generated.values()].find(entry => line.includes(packageRelativeCopyPath(entry.packagePath, folder)));
      return entry ? line.replace(/SHA-256 `[^`]+`/, `SHA-256 \`${entry.checksum!.slice(0, 16)}…\``) : line;
    }).join("\n");
    copy.sourceChecksum ??= copy.bytes != null ? sha256Bytes(copy.bytes) : copy.checksum ?? sha256Text(original);
    copy.content = rewritten;
    copy.bytes = new TextEncoder().encode(rewritten);
  }
  return replaced;
}

/** Primer binding records use exact paths within the recipient package vault. */
function retargetNoteSources(
  copies: NotebookExportPackageEntry[],
  packageFolder: string,
  liveResolver?: NotebookExportLinkpathResolver,
): void {
  const key = (path: string): string => normalizePath(path).toLocaleLowerCase("en-US");
  const destinations = new Map(copies.flatMap(copy => copy.sourcePath ? [[key(copy.sourcePath), packageRelativeCopyPath(copy.packagePath, packageFolder)] as const] : []));
  const resolve = createNotebookExportLinkpathResolver(copies.flatMap(copy => copy.sourcePath ? [copy.sourcePath] : []), liveResolver);
  for (const copy of copies) {
    const original = pickNoteBody(copy, new Map(), {});
    if (original === undefined) continue;
    let rewritten = original;
    if (original.includes("molbio-digest-fragment")) {
      const metadata = readCloningNoteMetadata(original, undefined);
      const record = metadata["molbio-digest-fragment"] as SavedDigestFragmentRecord | undefined;
      const source = record?.source?.path && resolve(record.source.path, copy.sourcePath ?? copy.packagePath);
      const destination = source && destinations.get(key(source));
      if (record && destination) rewritten = writeCloningNoteMetadata(rewritten, {
        ...metadata, "molbio-digest-fragment": portableSavedDigestFragmentRecord(record, destination),
      });
    }
    if (Array.isArray(parseSourceFrontmatter(rewritten).frontmatter?.primers)) rewritten = mutateSourceFrontmatter(rewritten, (fm) => {
      for (const row of fm.primers as unknown[]) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const record = row as Record<string, unknown>;
        if (typeof record.templatePath !== "string") continue;
        const source = resolve(record.templatePath, copy.sourcePath ?? copy.packagePath);
        const destination = source && destinations.get(key(source));
        if (destination) record.templatePath = destination;
      }
    });
    if (rewritten === original) continue;
    copy.sourceChecksum ??= copy.bytes != null ? sha256Bytes(copy.bytes) : copy.checksum ?? sha256Text(original);
    copy.content = rewritten;
    copy.bytes = new TextEncoder().encode(rewritten);
  }
}

function rewriteUnsharedNoteLinks(
  copies: NotebookExportPackageEntry[],
  outsidePaths: readonly string[],
  liveResolver?: NotebookExportLinkpathResolver,
  leftOutFiles: readonly string[] = [],
): void {
  const includedPaths = copies.flatMap((copy) => copy.sourcePath ? [copy.sourcePath] : []);
  const key = (path: string): string => normalizePath(path).toLowerCase();
  const included = new Set(includedPaths.map(key));
  const leftOut = new Set(leftOutFiles.map(key));
  const resolve = createNotebookExportLinkpathResolver([...includedPaths, ...outsidePaths], liveResolver);
  const resolveLeftOut = createNotebookExportLinkpathResolver(leftOutFiles);
  for (const copy of copies) {
    if (!isNoteCopy(copy) && !isNotebookExportMarkdownArtifact(copy.sourcePath ?? copy.packagePath, copy.mimeType)) continue;
    const original = pickNoteBody(copy, new Map(), {});
    if (original === undefined) continue;
    const rewritten = mapNotebookExportNoteLinks(omitNotebookExportActivity(original), (target, label) => {
      let path = target.split("#")[0];
      try { path = decodeURIComponent(path); } catch { /* Preserve invalid URL escapes. */ }
      if (!path || /^[a-z][a-z\d+.-]*:/i.test(path)) return undefined;
      const source = copy.sourcePath ?? copy.packagePath;
      const destination = resolve(path, source) ?? (leftOut.size ? resolveLeftOut(path, source) : undefined);
      if (!destination || included.has(key(destination))) return undefined;
      // A left-out file keeps its name as text instead of a broken link.
      if (leftOut.has(key(destination))) {
        const name = /^\s*(?:\d+(?:x\d+)?)?\s*$/.test(label) ? basename(destination) : label;
        return `${name.replace(/[[\]]/g, "\\$&")} (not shared)`;
      }
      if (!/\.md$/i.test(destination)) return undefined;
      return `${label.replace(/[[\]]/g, "\\$&")} (not shared)`;
    });
    if (rewritten === original) continue;
    copy.sourceChecksum ??= copy.bytes != null ? sha256Bytes(copy.bytes) : copy.checksum ?? sha256Text(original);
    copy.content = rewritten;
    copy.bytes = new TextEncoder().encode(rewritten);
  }
}

/** A note copy that gave README.md to the generated guide has a new name.
 * Point wikilinks, embeds, inline links and reference definitions that
 * resolve to its source note at that name; nothing else is edited. */
function retargetRenamedNoteLinks(
  copies: NotebookExportPackageEntry[],
  renamed: readonly DisplacedCopy[],
  packageFolder: string,
  outsidePaths: readonly string[],
  liveResolver?: NotebookExportLinkpathResolver,
): void {
  const key = (path: string): string => normalizePath(path).replace(/\.md$/i, "").toLowerCase();
  const targets = new Map(renamed.filter(moved => moved.entry.sourcePath).map(moved => [
    key(moved.entry.sourcePath!), packageRelativeCopyPath(moved.entry.packagePath, packageFolder),
  ]));
  const resolve = createNotebookExportLinkpathResolver(
    [...copies.flatMap(copy => copy.sourcePath ? [copy.sourcePath] : []), ...outsidePaths], liveResolver);
  for (const copy of copies) {
    if (!isNoteCopy(copy) && !isNotebookExportMarkdownArtifact(copy.sourcePath ?? copy.packagePath, copy.mimeType)) continue;
    const original = pickNoteBody(copy, new Map(), {});
    if (original === undefined) continue;
    const current = packageRelativeCopyPath(copy.packagePath, packageFolder);
    // The renamed package path for a link written in this note, if it names a renamed note.
    const renamedPath = (target: string): string | undefined => {
      let path = target.split("#")[0];
      try { path = decodeURIComponent(path); } catch { /* Keep invalid URL escapes as written. */ }
      if (!path || /^[a-z][a-z\d+.-]*:/i.test(path)) return undefined;
      const destination = resolve(path, copy.sourcePath ?? copy.packagePath);
      return destination ? targets.get(key(destination)) : undefined;
    };
    const rewritten = rewriteOutsideFencedBlocks(original, chunk => chunk
      // [[Note]], [[Note#Heading|alias]], ![[Note]]
      .replace(/(!?\[\[)([^\]|#\r\n]+)((?:#[^\]|\r\n]*)?(?:\|[^\]\r\n]*)?\]\])/g,
        (whole, open: string, target: string, rest: string) => {
          const to = renamedPath(target.trim());
          if (!to) return whole;
          // Without an alias the link text was the old name; keep it.
          const alias = rest.includes("|") ? rest : `${rest.slice(0, -2)}|${target.trim()}${rest.slice(0, -2)}]]`;
          return `${open}${to.replace(/\.md$/i, "")}${alias}`;
        })
      // [label](destination "title"), [label](<destination>) and [label]: destination
      .replace(/(\]\([ \t]*|^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)(<[^>\r\n]*>|[^\s)]*)/gm, (whole, open: string, raw: string) => {
        const destination = raw.replace(/^<|>$/g, "");
        const to = renamedPath(destination);
        if (!to) return whole;
        const link = `${encodeForLink(relativePackageLinkTarget(to, current))}${destination.replace(/^[^#]*/, "")}`;
        return `${open}${raw[0] === "<" ? `<${link}>` : link}`;
      }));
    if (rewritten === original) continue;
    copy.sourceChecksum ??= copy.bytes != null ? sha256Bytes(copy.bytes) : copy.checksum ?? sha256Text(original);
    copy.content = rewritten;
    copy.bytes = new TextEncoder().encode(rewritten);
  }
}

function collectNoteFacts(plan: NotebookExportPlan): Map<string, string> {
  const out = new Map<string, string>();
  for (const obj of plan.researchObjects) {
    if (obj.body && obj.body.trim()) {
      const key = obj.id ?? obj.title;
      if (key) out.set(key.toLowerCase(), obj.body);
      out.set(obj.title.toLowerCase(), obj.body);
    }
  }
  return out;
}

function rewriteNoteCopiesForPandoc(
  copies: NotebookExportPackageEntry[],
  facts: Map<string, string>,
  noteContents: Record<string, string>,
  packageFolder: string,
  indexCopies: NotebookExportPackageEntry[] = copies,
  embedded?: Map<NotebookExportPackageEntry, string[]>,
): void {
  const noteIndex = buildNoteIndex(indexCopies, packageFolder);
  for (const copy of copies) {
    const original = pickNoteBody(copy, facts, noteContents);
    if (original == null) continue;
    const names = new Set<string>();
    copy.content = pandocFriendlyMarkdown(original, {
      noteIndex,
      deferImages: true,
      currentPath: packageRelativeCopyPath(copy.packagePath, packageFolder),
      onNoteEmbed: embedded && (name => { names.add(name); }),
    });
    if (names.size) embedded?.set(copy, [...names]);
  }
}

function hydratePandocFallbackSnapshots(
  copies: NotebookExportPackageEntry[],
  facts: Map<string, string>,
  noteContents: Record<string, string>,
  includePrivate: boolean,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  for (const copy of copies) {
    if (copy.bytes != null || typeof copy.content === "string") continue;
    const source = pickNoteBody(copy, facts, noteContents);
    if (source == null) continue;
    const sourceBytes = new TextEncoder().encode(source);
    copy.sourceChecksum = sha256Bytes(sourceBytes);
    if (includePrivate) {
      copy.content = source;
      copy.bytes = sourceBytes;
      continue;
    }
    const projected = projectPublicNotebookExportNote({
      sourcePath: copy.sourcePath ?? copy.packagePath,
      content: source,
      bytes: sourceBytes,
      excludedPrivateReferences: privateReferences,
      resolveLinkpath,
    });
    copy.content = projected.content;
    copy.bytes = projected.bytes;
  }
}

function pickNoteBody(
  copy: NotebookExportPackageEntry,
  facts: Map<string, string>,
  noteContents: Record<string, string>,
): string | undefined {
  const sourcePath = copy.sourcePath ?? copy.packagePath;
  // A captured note snapshot is authoritative. Caller-provided maps are only
  // a compatibility fallback for plans that predate captured bytes/content;
  // they must never replace the bytes that the package hash represents.
  if (copy.bytes != null) {
    return new TextDecoder().decode(copy.bytes instanceof Uint8Array ? copy.bytes : new Uint8Array(copy.bytes));
  }
  if (typeof copy.content === "string") return copy.content;
  // Source-path identity is the only safe lookup. A basename/name fallback
  // can select an excluded private note that happens to share a title with an
  // included copy.
  const explicit = noteContents[sourcePath] ?? noteContents[normalizePath(sourcePath)];
  if (typeof explicit === "string") return explicit;
  const factKeys = [copy.sourcePath, copy.name, basename(copy.packagePath)]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.toLowerCase());
  for (const key of factKeys) {
    const body = facts.get(key);
    if (body != null) return body;
  }
  return undefined;
}

function buildNoteIndex(copies: NotebookExportPackageEntry[], packageFolder: string): Map<string, string> {
  const candidates = new Map<string, Set<string>>();
  for (const copy of copies) {
    const packageRelative = packageRelativeCopyPath(copy.packagePath, packageFolder);
    const targets = [
      copy.sourcePath,
      copy.sourcePath ? basename(copy.sourcePath) : null,
      packageRelative,
      basename(packageRelative),
      copy.name,
    ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    for (const target of targets) {
      const key = noteIndexKey(target);
      if (!key) continue;
      const set = candidates.get(key) ?? new Set<string>();
      set.add(packageRelative);
      candidates.set(key, set);
    }
  }
  const out = new Map<string, string>();
  for (const [key, paths] of candidates) {
    if (paths.size === 1) out.set(key, [...paths][0]);
  }
  return out;
}

function collectCitationKeys(
  noteCopies: NotebookExportPackageEntry[],
  operationReportCopies: NotebookExportPackageEntry[],
  plan: NotebookExportPlan,
  noteContents: Record<string, string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const copy of [...noteCopies, ...operationReportCopies]) {
    // Prefer the exact captured bytes/checksum snapshot. A package caller may
    // still provide noteContents for legacy plans without bytes, but it is
    // consulted only by the included copy's exact source path.
    const sourceTexts = exactIncludedNoteSources(copy, plan, noteContents);
    for (const sourceText of sourceTexts) {
      for (const key of extractPandocCitationKeys(sourceText)) {
        const lower = key.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(key);
      }
    }
  }
  return out.sort(codeUnitOrder);
}

function exactIncludedNoteSources(
  copy: NotebookExportPackageEntry,
  plan: NotebookExportPlan,
  noteContents: Record<string, string>,
): string[] {
  if (copy.bytes != null) {
    return [new TextDecoder().decode(copy.bytes instanceof Uint8Array ? copy.bytes : new Uint8Array(copy.bytes))];
  }
  if (typeof copy.content === "string") return [copy.content];
  const sourcePath = copy.sourcePath;
  if (!sourcePath) return [];
  const direct = noteContents[sourcePath] ?? noteContents[normalizePath(sourcePath)];
  if (typeof direct === "string") return [direct];
  // Older pure-plan callers supplied a typed body/summary without captured
  // bytes. Retain that compatibility only for the included copy matched by
  // source identity; never walk all researchObjects or noteContents values.
  const sourceKeys = new Set([
    normalizePath(sourcePath).replace(/\.md$/i, "").toLowerCase(),
    basename(sourcePath).replace(/\.md$/i, "").toLowerCase(),
  ]);
  const object = plan.researchObjects.find((candidate) => [
    candidate.id,
    candidate.title,
  ].some((value) => typeof value === "string" && sourceKeys.has(normalizePath(value).replace(/\.md$/i, "").toLowerCase())));
  if (!object) return [];
  return [object.body, object.summary].filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** Read only included, privacy-projected snapshots, never vault-wide metadata.
 * A literature note can carry its citation as a nested `citation:` object, as
 * top-level properties (`citekey`, `title`, `authors`, `year`, `doi`,
 * `journal`), or as the Article template's `- Citekey:` and `- DOI:` lines. */
function includedNoteCslLibrary(
  copies: NotebookExportPackageEntry[],
  plan: NotebookExportPlan,
  noteContents: Record<string, string>,
  sources: Map<string, string> = new Map(),
): Record<string, CslJsonEntry> {
  const library = Object.create(null) as Record<string, CslJsonEntry>;
  const text = (value: unknown): string | undefined => typeof value === "string" && value.trim()
    ? value.trim()
    : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
  for (const copy of copies) {
    for (const source of exactIncludedNoteSources(copy, plan, noteContents)) {
      const fm = parseSourceFrontmatter(source).frontmatter;
      if (!fm) continue;
      const body = source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
      // The Article template's lines count only in an article note.
      const article = [fm["molbio-research-kind"], fm.type].some((kind) => /^(?:molbio-)?article$/i.test(text(kind) ?? ""));
      const line = (label: string): string | undefined => article
        ? text(new RegExp(`^[ \\t]*[-*+][ \\t]+${label}:[ \\t]*([^\\s\\]\\[]+)[ \\t]*$`, "im").exec(body)?.[1])
        : undefined;
      const citation = researchCitationFromCapturedFrontmatter(fm);
      const key = citation?.citekey ?? text(fm.citekey) ?? line("Citekey");
      const title = citation?.title ?? text(fm.title)
        ?? text(/^#[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1]) ?? basename(copy.sourcePath ?? copy.packagePath).replace(/\.md$/i, "");
      if (!key?.trim() || !title?.trim()) continue;
      // "Chalfie M, Tu Y" and "Smith, John; Doe, Jane" both name two people.
      const names = text(fm.authors ?? fm.author) ?? "";
      const people = Array.isArray(fm.authors ?? fm.author) ? (fm.authors ?? fm.author) as unknown[]
        : names.split(/;/.test(names) ? /\s*;\s*/ : /\s+and\s+/.test(names) ? /\s+and\s+/ : /\s*,\s*/);
      const authors = citation?.authors?.map((author) => author.family || author.given
        ? { family: author.family, given: author.given }
        : { literal: author.name })
        ?? people.flatMap((person) => text(person) ? [{ literal: text(person)! }] : []);
      const year = citation?.year ?? Number(/^\d{4}$/.exec(text(fm.year) ?? "")?.[0] ?? Number.NaN);
      library[key.toLowerCase()] = {
        id: key,
        type: "article-journal",
        title,
        DOI: citation?.doi ?? text(fm.doi) ?? line("DOI"),
        URL: citation?.url ?? text(fm.url),
        author: authors.length ? authors : undefined,
        issued: Number.isFinite(year) ? { "date-parts": [[year]] } : undefined,
        "container-title": citation?.journal ?? text(fm.journal),
        volume: citation?.volume ?? text(fm.volume),
        issue: citation?.issue ?? text(fm.issue),
        page: citation?.pages ?? text(fm.pages),
      };
      sources.set(key.toLowerCase(), basename(copy.sourcePath ?? copy.packagePath).replace(/\.md$/i, ""));
    }
  }
  return library;
}

function missingCitationMessage(key: string): string {
  return `No shared note has the citation key ${key}. Add \`citekey: ${key}\`, \`title\`, \`authors\`, \`year\` and \`doi\` properties to its literature note, link it from the project, and export again.`;
}

/** Name the properties a found literature note still needs. */
function incompleteCitationMessage(key: string, entry: CslJsonEntry, note: string): string | undefined {
  const missing = [entry.author?.length ? "" : "authors", entry.issued ? "" : "year"].filter(Boolean);
  return missing.length ? `${key}: add ${missing.map((name) => `\`${name}\``).join(" and ")} to the properties of ${note}.` : undefined;
}

function stubCslEntry(key: string): CslJsonEntry {
  return {
    id: key,
    type: "book",
    title: `Pending citation: ${key}`,
    note: missingCitationMessage(key),
  };
}

/** Walk logical settings/CSL data, never their escaped serialization. */
function mapPandocStrings(value: unknown, project: (text: string) => string): unknown {
  if (typeof value === "string") return project(value);
  if (Array.isArray(value)) return value.map(child => mapPandocStrings(child, project));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .map(([key, child]) => [project(key), mapPandocStrings(child, project)]));
  return value;
}

function buildPandocDefaultsYaml(
  referencesFile: string,
  filterFile: string,
  custom: PandocDefaults | undefined,
  title: string,
  projectText: (text: string) => string,
  warnings: NotebookExportPlanWarning[],
  writtenPaths: ReadonlySet<string>,
): { yaml: string; siunitxLoaded: boolean } {
  const drop = (setting: string): void => {
    const safeSetting = projectText(setting);
    // The reader is replaced, not dropped: say what happened to the sender's choice.
    const message = safeSetting === "from" ? "Pandoc reader replaced; packages use one fixed Markdown reader."
      : safeSetting.startsWith("from.+") ? `Removed ${safeSetting.slice("from.".length)}.`
      : `Dropped unsafe Pandoc setting ${safeSetting}.`;
    warnings.push({ code: "unsafe-pandoc-setting", target: safeSetting, message });
  };
  const safeCustom = filterPandocDefaults(custom, drop);
  const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const suppliedMetadata = record(safeCustom.metadata);
  const metadata = filterPandocMetadata(suppliedMetadata, drop, writtenPaths);
  const customVariables = record(safeCustom.variables);
  const variables: Record<string, unknown> = {};
  const safeVariableValue = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.length > 0 && value.every(child => !Array.isArray(child) && safeVariableValue(child));
    return (typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))
      && /^[\p{L}\p{N} .,:=+/-]+$/u.test(String(value));
  };
  for (const [key, value] of Object.entries(customVariables)) {
    if (key === "header-includes") continue;
    if (SAFE_PANDOC_VARIABLES.has(key) && safeVariableValue(value)
      && (key !== "documentclass" || isSafePandocDocumentClass(value))) variables[key] = value;
    else drop(`variables.${key}`);
  }
  const headers: string[] = [];
  for (const [location, settings] of [["metadata", suppliedMetadata], ["variables", customVariables]] as const) {
    if (!Object.prototype.hasOwnProperty.call(settings, "header-includes")) continue;
    const supplied = settings["header-includes"];
    const entries = Array.isArray(supplied) ? supplied : [supplied];
    for (const [index, entry] of entries.entries()) {
      const match = typeof entry === "string" ? /^\\usepackage\{([a-z]+)\}$/.exec(entry.trim()) : null;
      if (match && SAFE_PANDOC_HEADER_PACKAGES.has(match[1])) headers.push(match[0]);
      else drop(`${location}.header-includes${Array.isArray(supplied) ? `[${index}]` : ""}`);
    }
  }
  // Metadata header-includes must never provide a second raw-template route.
  delete metadata["header-includes"];
  // Match the reading copy's title projection before it enters PDF metadata.
  const safeTitle = projectText(title)
    .replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>#!|]/g, "\\$&") || "Research project";
  const writer = safePandocWriter(safeCustom.to, drop);
  const defaults: Record<string, unknown> = {
    from: safePandocReader(safeCustom.from, drop),
    // Let the output filename select the writer unless a caller pins it.
    ...(writer ? { to: writer } : {}),
    citeproc: safeCustom.citeproc !== false,
    bibliography: normalizePandocBibliography(safeCustom.bibliography, referencesFile, writtenPaths, drop),
    // Pandoc runs citeproc before this list, so cited text is checked too.
    filters: [filterFile],
    metadata: { "title-meta": safeTitle, lang: "en-US", ...metadata },
    variables: {
      pdfstandard: "ua-2",
      // Run-in headings can bind deep-heading links to the previous heading.
      "block-headings": true,
      // Latin Modern lacks ′, Greek and arrows; LuaLaTeX takes them from the
      // math font every TeX Live has, so no glyph prints as a blank (PDF/UA-2).
      mainfont: "Latin Modern Roman",
      mainfontfallback: ["Latin Modern Math:"],
      ...variables,
      // LaTeX's default floats collect figures after the main tag tree.
      // In-place figures retain the source reading order and their captions.
      "header-includes": [
        ...headers,
        "\\usepackage{float}",
        "\\floatplacement{figure}{H}",
      ],
    },
  };
  for (const key of SAFE_PANDOC_DEFAULT_KEYS) {
    if (key !== "to" && key in safeCustom && !(key in defaults)) defaults[key] = safeCustom[key];
  }
  const projected = mapPandocStrings(defaults, projectText) as Record<string, unknown>;
  const emittedHeaders = (projected.variables as Record<string, unknown>)["header-includes"] as string[];
  const siunitxLoaded = emittedHeaders.includes("\\usepackage{siunitx}");
  projected.metadata = mapPandocStrings(projected.metadata, text => sanitizePandocMath(text, siunitxLoaded).markdown);
  return { yaml: renderYaml(projected), siunitxLoaded };
}

/** Every package uses the one reader the math filter follows. The sender's
 * Markdown variant and extension switches are dropped and named. */
function safePandocReader(value: unknown, drop: (setting: string) => void): string {
  let reader = typeof value === "string" ? value.trim() : "";
  for (const extension of UNSAFE_PANDOC_READER_EXTENSIONS) {
    reader = reader.replace(new RegExp(`([+-])${extension}(?=[+-]|$)`, "g"), (_match, sign: string) => {
      if (sign === "+") drop(`from.+${extension}`);
      return "";
    });
  }
  // Pandoc's markdown reader already reads citations; the switches that
  // every package forces are no choice of the sender's.
  reader = reader.replace(/[+-]yaml_metadata_block(?=[+-]|$)|\+citations(?=[+-]|$)/g, "");
  if (reader && reader !== "markdown") drop("from");
  return SAFE_PANDOC_READER;
}

function filterPandocDefaults(custom: PandocDefaults | undefined, drop: (setting: string) => void): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!custom || typeof custom !== "object") return out;
  for (const [key, value] of Object.entries(custom)) {
    if (!SAFE_PANDOC_DEFAULT_KEYS.has(key)) { drop(key); continue; }
    if (key === "highlight-style") {
      if (typeof value !== "string" || !SAFE_PANDOC_HIGHLIGHT_STYLES.has(value.trim().toLowerCase())) { drop(key); continue; }
      out[key] = value.trim().toLowerCase();
      continue;
    }
    if (key === "html-math-method") {
      if (typeof value !== "string" || !SAFE_PANDOC_MATH_METHODS.has(value.trim().toLowerCase())) { drop(key); continue; }
      out[key] = value.trim().toLowerCase();
      continue;
    }
    out[key] = cloneYamlValue(value);
  }
  return out;
}

function cloneYamlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneYamlValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, key, { value: cloneYamlValue(child), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function normalizePandocBibliography(value: unknown, fallback: string, writtenPaths: ReadonlySet<string>, drop: (setting: string) => void): string | string[] {
  if (value === undefined) return fallback;
  if (isSafePandocBibliography(value, writtenPaths)) return value as string | string[];
  drop("bibliography");
  return fallback;
}

function renderYaml(value: unknown, indent = 0): string {
  if (Array.isArray(value)) return renderYamlArray(value, indent);
  if (isYamlObject(value)) return renderYamlObject(value, indent);
  return `${" ".repeat(indent)}${renderYamlScalar(value)}\n`;
}

function renderYamlObject(value: Record<string, unknown>, indent: number): string {
  const keys = Object.keys(value);
  if (keys.length === 0) return `${" ".repeat(indent)}{}\n`;
  return keys.map((key) => renderYamlKeyValue(key, value[key], indent)).join("");
}

function renderYamlKeyValue(key: string, value: unknown, indent: number): string {
  const pad = " ".repeat(indent);
  const renderedKey = renderYamlKey(key);
  if (Array.isArray(value)) {
    return value.length === 0
      ? `${pad}${renderedKey}: []\n`
      : `${pad}${renderedKey}:\n${renderYamlArray(value, indent + 2)}`;
  }
  if (isYamlObject(value)) {
    return Object.keys(value).length === 0
      ? `${pad}${renderedKey}: {}\n`
      : `${pad}${renderedKey}:\n${renderYamlObject(value, indent + 2)}`;
  }
  return `${pad}${renderedKey}: ${renderYamlScalar(value)}\n`;
}

function renderYamlArray(value: unknown[], indent: number): string {
  const pad = " ".repeat(indent);
  return value.map((item) => {
    if (Array.isArray(item)) {
      return item.length === 0
        ? `${pad}- []\n`
        : `${pad}-\n${renderYamlArray(item, indent + 2)}`;
    }
    if (isYamlObject(item)) {
      if (Object.keys(item).length === 0) return `${pad}- {}\n`;
      const keys = Object.keys(item);
      const first = keys[0];
      const firstValue = item[first];
      if (isYamlObject(firstValue) || Array.isArray(firstValue)) {
        return `${pad}-\n${renderYamlObject(item, indent + 2)}`;
      }
      const firstLine = `${pad}- ${renderYamlKey(first)}: ${renderYamlScalar(firstValue)}\n`;
      const rest = keys.slice(1).map((key) => renderYamlKeyValue(key, item[key], indent + 2)).join("");
      return firstLine + rest;
    }
    return `${pad}- ${renderYamlScalar(item)}\n`;
  }).join("");
}

function isYamlObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function renderYamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

function renderYamlScalar(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  return JSON.stringify(String(value));
}

function pandocLinkTarget(target: string, noteIndex: PandocNoteIndex | undefined, currentPath?: string): string {
  const [path, anchor] = target.split("#", 2);
  const cleanPath = path.trim();
  const cleanAnchor = anchor != null ? `#${anchor.trim().replace(/\s+/g, "-").toLowerCase()}` : "";
  if (!cleanPath) return cleanAnchor;
  const indexedTarget = resolveIndexedPandocTarget(cleanPath, noteIndex);
  if (indexedTarget) return `${encodeForLink(relativePackageLinkTarget(indexedTarget, currentPath))}${cleanAnchor}`;
  const hasExt = /\.[A-Za-z0-9]+$/.test(cleanPath);
  // Append `.md` whenever the target is extension-less. Pandoc resolves
  // relative `.md` siblings naturally; Obsidian wiki-links without an
  // extension always referenced markdown notes regardless of presence in
  // the package, so this preserves intent for documents Pandoc renders.
  const packageRelativeTarget = hasExt ? cleanPath : `${cleanPath}.md`;
  const resolvedTarget = cleanPath.includes("/")
    ? relativePackageLinkTarget(packageRelativeTarget, currentPath)
    : packageRelativeTarget;
  if (!hasExt) {
    return `${encodeForLink(resolvedTarget)}${cleanAnchor}`;
  }
  return `${encodeForLink(resolvedTarget)}${cleanAnchor}`;
}

function resolveIndexedPandocTarget(target: string, noteIndex: PandocNoteIndex | undefined): string | null {
  if (!noteIndex) return null;
  const key = noteIndexKey(target);
  if (!key) return null;
  if (noteIndex instanceof Map) {
    return noteIndex.get(key) ?? null;
  }
  return null;
}

function noteIndexKey(value: string): string {
  // Obsidian omits .md for note links; other extensions identify attachments.
  // A generated pUC19.gb must not compete with pUC19.md for [[pUC19]].
  return value.replace(/\.md$/i, "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .trim()
    .toLowerCase();
}

function packageRelativeCopyPath(packagePathValue: string, packageFolder: string): string {
  const normalizedPackagePath = normalizePath(packagePathValue);
  const normalizedFolder = normalizePath(packageFolder).replace(/\/+$/, "");
  const prefix = normalizedFolder ? `${normalizedFolder}/` : "";
  return prefix && normalizedPackagePath.startsWith(prefix)
    ? normalizedPackagePath.slice(prefix.length)
    : normalizedPackagePath;
}

function relativePackageLinkTarget(packageRelativeTarget: string, currentPath?: string): string {
  const target = normalizePath(packageRelativeTarget);
  const current = currentPath ? normalizePath(currentPath) : "";
  if (!current || !target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return target;
  const currentParts = current.split("/");
  currentParts.pop();
  const targetParts = target.split("/");
  while (currentParts.length > 0 && targetParts.length > 0 && currentParts[0] === targetParts[0]) {
    currentParts.shift();
    targetParts.shift();
  }
  const prefix = currentParts.map(() => "..");
  const relative = [...prefix, ...targetParts].join("/");
  return relative || basename(target);
}

function encodeForLink(value: string): string {
  // Encode spaces and a small set of unsafe characters but keep the path
  // structure readable for humans inspecting the markdown.
  return String(value).replace(/[ ()<>"]/g, (char) => encodeURIComponent(char));
}

function stripExtension(value: string): string {
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return value;
  return value.slice(0, dot);
}

// Re-export `NotebookExportNoteFact` as a hint for callers that import this
// module — used by the materializer to feed `noteContents` from the vault.
export type { NotebookExportNoteFact };
