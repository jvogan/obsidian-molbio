import { hasPublicFragmentEvidence } from "./fragment-evidence-privacy.mjs";
import { createHash } from "crypto";
import { privateSourceBiologicalSequenceRuns, publicBiologicalSequenceKmers, publicBiologicalSequenceWindows } from "./private-sequence-evidence.mjs";
import { CURATED_PUBLIC_SEQUENCES } from "./public-sequence-corpus.mjs";
import { createPublicSequenceIndex, addPublicSequenceNote, finishPublicSequenceIndex, privateSequenceKmersOutsideWhitelist, publicSequenceSourcesByPath, privateSequenceMatches, publicReferenceProseSource, publicReferenceProseValue } from "./public-sequence-policy.mjs";
import { fencedCodeRanges, projectGenBankArchives, readGenBankArchiveEvidence, privateGenBankArchiveReviewReason, PRIVATE_DNA_WIDTH, biologicalSequenceRuns, biologicalSequenceKmers } from "./genbank-archive-privacy.mjs";
import { privateProseSpans, privateFrontmatterProseSpans, privateProseOccurs, distinctivePrivateIdentifiers, PUBLIC_SOURCE_IDENTIFIER_LABELS, normalizePrivateProse, distinctivePrivateHeadings, privateReferenceLinks, privateProseExactTerms, addPrivateRuns, firstPrivateRun, privateRunTexts, privateFrontmatterRunTexts } from "./private-prose.mjs";
import { markdownPlainText, publishedPrivacyText, markdownWikilinkLabel, stripMarkdownComments, privacyYamlBodies, privacyYamlQuotedScalars } from "./markdown-plain-text.mjs";
import { createPublicReferenceCheck } from "./projection-public-references.mjs";
import { decodeCredentialUrlText, redactCredentialUrls } from "./artifact-url-privacy.mjs";
import { htmlReference } from "./html-entity-table.mjs";
/**
 * Pure MolBio -> GBrain projection planner.
 *
 * The Obsidian vault remains authoritative. This module produces a derived,
 * disposable Markdown tree for GBrain to index. The default `coordination`
 * profile includes structured team metadata and links, but no note bodies,
 * sequence-bearing fields, or credentials. `knowledge` adds a redacted copy
 * of the note body.
 */

import { MOLBIO_ID_FIELDS as IDENTITY_FIELDS, readMolBioId } from "./molbio-identity.mjs";

import { hasInlinePrivateTagInMarkdown, isResearchFrontmatterPrivate, normalizeResearchFrontmatterKey, RESEARCH_PRIVACY_FRONTMATTER_KEYS } from "./notebook-privacy.mjs";
import { NOTE_REFERENCE_FIELDS } from "./note-reference-fields.mjs";
import { NOTE_REFERENCE_ADVICE } from "./note-reference-advice.mjs";

export const MOLBIO_GBRAIN_SCHEMA_VERSION = "molbio.gbrain-projection.v1";
export const MOLBIO_GBRAIN_PACK_NAME = "molbio-team";
// Must match the app's persisted direct-Sanger evidence contract. A focused
// test binds this add-on constant to src/plasmid/sanger-msa.ts.
export const DIRECT_SANGER_VERIFICATION_EVIDENCE_VERSION = 7;

export const GBRAIN_PROJECTION_PROFILES = ["coordination", "knowledge"];

/** Why a page is skipped when text from a private note is still in it. */
export const PRIVATE_CONTENT_SKIP_REASON = "it repeats text from a private note";

/** Why a note is skipped when its page cannot be built, so nothing in it was checked. */
export const UNREADABLE_NOTE_SKIP_REASON = "a line in it could not be checked for sequences";

const ROUTES = new Map([
  ["plasmid", ["molbio/constructs", "molbio-construct"]],
  ["construct", ["molbio/constructs", "molbio-construct"]],
  ["protein", ["molbio/constructs", "molbio-construct"]],
  ["part", ["molbio/constructs", "molbio-construct"]],
  ["assembly-level", ["molbio/constructs", "molbio-construct"]],
  ["inventory", ["molbio/inventory", "molbio-inventory"]],
  ["material", ["molbio/materials", "molbio-material"]],
  ["sample", ["molbio/samples", "molbio-sample"]],
  ["dataset", ["molbio/datasets", "molbio-dataset"]],
  ["result", ["molbio/results", "molbio-result"]],
  ["article", ["molbio/articles", "molbio-article"]],
  ["primer", ["molbio/oligos", "molbio-oligo"]],
  ["oligo", ["molbio/oligos", "molbio-oligo"]],
  ["operation-report", ["molbio/operations", "molbio-operation"]],
  ["analysis", ["molbio/operations", "molbio-operation"]],
  ["protocol", ["molbio/protocols", "molbio-protocol"]],
  ["protocol-run", ["molbio/experiments", "molbio-experiment"]],
  ["project", ["molbio/projects", "molbio-project"]],
  ["experiment", ["molbio/experiments", "molbio-experiment"]],
  ["review", ["molbio/reviews", "molbio-review"]],
  ["verification", ["molbio/reviews", "molbio-review"]],
  ["artifact", ["molbio/artifacts", "molbio-artifact"]],
  ["sync-run", ["molbio/provenance", "molbio-provenance"]],
  ["object-revision", ["molbio/provenance", "molbio-provenance"]],
  ["provenance", ["molbio/provenance", "molbio-provenance"]],
  ["other", ["molbio/notes", "molbio-note"]],
]);

const FOLDER_KIND_HINTS = [
  [/^inventory\//i, "inventory"],
  [/^plasmids?\//i, "plasmid"],
  [/^constructs?\//i, "construct"],
  [/^(primers?|oligos?)\//i, "oligo"],
  [/^protocols?\//i, "protocol"],
  [/^projects?\//i, "project"],
  [/^experiments?\//i, "experiment"],
  [/^reviews?\//i, "review"],
  [/^artifacts?\//i, "artifact"],
  [/^molbio\/provenance\//i, "provenance"],
  [/^molbio[ /]reports?\//i, "operation-report"],
];

const SECRET_KEY = /(api[-_ ]?key|access[-_ ]?token|auth(orization)?|bearer|cookie|credential|password|private[-_ ]?key|client[-_ ]?secret)/i;
const SEQUENCE_KEY = /(^|[-_ ])(sequence|sequences|bases|raw[-_ ]?(trace|reads?)|(?:aligned[-_ ]?)?(?:fasta|clustalw?|stockholm)|fastq|genbank|amino[-_ ]?acids?|nucleotides?|translation)($|[-_ ])/i;
const SECRET_LINE = /^.*(?:api[-_ ]?key|access[-_ ]?token|authorization|bearer|credential|password|private[-_ ]?key|client[-_ ]?secret)\s*[:=].*$/gim;
const MARKDOWN_REFERENCE = /&(?:#(?:x([0-9a-f]{1,6})|(\d{1,7}))|([a-z][a-z0-9]*));/gi;
const GENERIC_PRIVATE_NAMES = new Set([
  "project", "projects", "note", "notes", "result", "results", "protocol", "protocols",
  "experiment", "experiments", "sample", "samples", "study", "data", "readme", "index",
]);
const PUBLIC_SOURCE_IDENTIFIERS = new Set(PUBLIC_SOURCE_IDENTIFIER_LABELS.map(normalizePrivateProse));
// These Properties can be descriptive labels as well as note references.
const TEXT_OR_LINK_FIELDS = new Set(["project", "projects", "source_plasmid"]);

const COORDINATION_FIELDS = [
  "status", "review-status", "reviewStatus", "curation-status", "owner",
  "assignee", "due-date", "dueDate", "tags", "kind", "topology", "length",
  "sequence-hash", "verification-status", "molbio-verification-status",
  "molbio-verification-evidence-version",
  "concentration", "amount", "expiry", "vendor", "catalog", "lot", "barcode",
  "receivedAt", "openedAt", "biosafety", "storageTemp", "createdAt", "updatedAt",
  "freezer", "shelf", "box", "well", "plate-id", "plateId", "sample",
  "operation", "checksum", "mime-type", "mimeType", "role", "run-id", "runId",
  "molbio-status",
];

const RELATION_FIELDS = [
  { output: "derived_from", label: "Derived from", keys: ["molbio-parent-notes", "molbio-parent-ids", "molbio-derived-from", "derived-from", "derivedFrom", "derivativeOf", "parent", "parents"] },
  { output: "children", label: "Children", keys: ["molbio-child-notes", "child-notes", "children"] },
  { output: "stock_of", label: "Stock of", keys: ["plasmidPath", "plasmid-path"] },
  { output: "has_stocks", label: "Inventory stocks", keys: ["inventory-stocks", "inventoryStocks", "inventory_stocks"] },
  { output: "uses_primers", label: "Primers", keys: ["molbio-primers-used", "primers-used", "primers_used", "primers"] },
  { output: "artifacts", label: "Artifacts", keys: ["artifacts", "artifact-paths", "molbio-artifact-paths", "outputs", "output-paths"] },
  { output: "protocols", label: "Protocols", keys: ["protocol", "protocols", "protocol-path", "protocolPath"] },
  { output: "projects", label: "Projects", keys: ["project", "projects", "project-path", "projectPath"] },
  { output: "verifies", label: "Verifies", keys: ["verifies", "built-against", "built_against", "reference", "references"] },
  { output: "inputs", label: "Inputs", keys: ["inputs", "input", "input-notes", "input-paths", "input_paths", "molbio-inputs", "molbio-source-notes", "molbio-source-note", "source-notes", "source_note", "source_id", "source_plasmid", "source_plasmid_id", "molbio-tree-source", "sources"] },
];

function isPrivateRecord(record) {
  return isResearchFrontmatterPrivate(record.frontmatter) || hasInlinePrivateTagInMarkdown(record.sourceText ?? record.body ?? "");
}

/** Attach Share's public-provenance context to a captured vault. Bare records
 * remain conservative, just like Share references without an explicit whitelist.
 * @template {{sourcePath: string, frontmatter: object, body: string, sourceText?: string, unreadableFrontmatter?: boolean, managedExport?: boolean}} T
 * @param {T[]} records
 * @param {readonly string[]} [builtInSequences]
 * @param {readonly string[]} [scopePaths] Included copies cannot supply their own public provenance.
 */
export function withGBrainPublicSequenceWhitelist(records, builtInSequences = CURATED_PUBLIC_SEQUENCES, scopePaths = records.map(record => record.sourcePath)) {
  const included = new Set(scopePaths.map(path => path.toLocaleLowerCase("en-US")));
  const sources = records.map(record => ({ ...record, frontmatter: withoutLoops(record.frontmatter) }));
  const privateRecords = sources.filter(record => !isAgentLedgerPath(record.sourcePath) && isPrivateRecord(record));
  const runs = privateRecords.flatMap((record, sourceIndex) => privateSourceBiologicalSequenceRuns(record.sourceText ?? record.body,
    record.unreadableFrontmatter ? null : record.frontmatter).map(run => ({ ...run, sourceIndex })));
  const index = createPublicSequenceIndex(builtInSequences, runs, privateRecords.map(record => record.sourceText ?? record.body));
  const notes = sources.filter(record => !isAgentLedgerPath(record.sourcePath) && !isPrivateRecord(record)
    && !record.managedExport && !isManagedExportPath(record.sourcePath)
    && !included.has(record.sourcePath.toLocaleLowerCase("en-US"))).map(publicSequenceSource);
  for (const note of publicSequenceSourcesByPath(notes).values()) addPublicSequenceNote(index, note);
  const publicSequenceWhitelist = finishPublicSequenceIndex(index);
  return records.map(record => ({ ...record, publicSequenceWhitelist }));
}

export function buildGBrainProjection(records, options = {}) {
  const steps = projectionSteps(records, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function buildGBrainProjectionAsync(records, options = {}, controls = {}) {
  // Give queued input and the progress label a turn before any vault work.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const steps = projectionSteps(records, options);
  const now = controls.now ?? (() => performance.now());
  const budgetMs = controls.budgetMs ?? 8;
  let deadline = now() + budgetMs;
  let step;
  while (true) {
    if (controls.signal?.aborted) throw new DOMException("Projection cancelled", "AbortError");
    step = steps.next();
    if (step.done) return step.value;
    if (now() >= deadline) {
      controls.onProgress?.(step.value.completed, step.value.total);
      await new Promise((resolve) => setTimeout(resolve, 0));
      deadline = now() + budgetMs;
    }
  }
}

function* projectionSteps(records, options) {
  if (!Array.isArray(records)) throw new Error("records must be an array");
  const profile = options.profile ?? "coordination";
  if (!GBRAIN_PROJECTION_PROFILES.includes(profile)) {
    throw new Error(`profile must be one of ${GBRAIN_PROJECTION_PROFILES.join("|")}`);
  }
  const visibility = clean(options.visibility) || "team";
  const includeSequences = profile === "knowledge" && options.includeSequences === true;
  const includeUnclassified = options.includeUnclassified === true;
  const includeExports = options.includeExports === true;
  if (options.scopePaths !== undefined && (!Array.isArray(options.scopePaths)
    || options.scopePaths.some((path) => typeof path !== "string" || !path))) {
    throw new Error("scopePaths must be a list of exact vault paths");
  }
  const scopePaths = options.scopePaths === undefined ? null : new Set(options.scopePaths);
  if (options.vaultPaths !== undefined && (!Array.isArray(options.vaultPaths)
    || options.vaultPaths.some((path) => typeof path !== "string"))) {
    throw new Error("vaultPaths must be a list of vault paths");
  }
  // Notes are the only records, so without this list an attachment cannot be told from a missing file.
  const vaultFiles = options.vaultPaths === undefined ? null : vaultFileIndex(options.vaultPaths);
  const warnings = [];
  const skipped = [];

  const total = records.length * 7;
  let completed = 0;
  const normalized = [];
  const privateRecords = [];
  const publicRecords = [];
  for (const value of records) {
    const record = normalizeRecord(value);
    normalized.push(record);
    (isAgentLedgerPath(record.sourcePath) || isPrivateRecord(record) ? privateRecords : publicRecords).push(record);
    // Artifact privacy also applies to references in the containing note's body.
    for (const artifact of isAgentLedgerPath(record.sourcePath) ? [] : structuredArtifacts(record.frontmatter)) {
      if (!isResearchFrontmatterPrivate(artifact)) continue;
      privateRecords.push(normalizeRecord({
        sourcePath: artifact.path || artifact.url || artifact.href || artifact.filename || artifact.name,
        frontmatter: { ...artifact, title: artifact.label || artifact.name },
      }));
    }
    yield { completed: ++completed, total };
  }
  const privacy = yield* buildPrivateReferencePolicySteps(privateRecords, publicRecords, () => ({ completed: ++completed, total }));
  const slugs = new Set();
  const pathGuard = finalPrivatePathGuard(privateRecords, publicRecords, options, slugs);
  const skipPrivate = (record, reason = PRIVATE_CONTENT_SKIP_REASON) => {
    skipped.push({ sourcePath: record.sourcePath, reason });
    warnings.push(`Skipped ${record.sourcePath}: ${reason}.`);
    registerPrivateReference(record, privacy);
    return false;
  };
  // The sequence reader fails on some lines, such as one that opens with a
  // quoted phrase holding a colon. Text it could not check is never shared:
  // that note is left out and named, and the other notes keep their pages.
  const readOrLeaveOut = (record, read) => {
    try {
      return read();
    } catch {
      return skipPrivate(record, UNREADABLE_NOTE_SKIP_REASON);
    }
  };
  const candidates = [];
  for (const record of normalized) {
    const include = (() => {
      // Scope controls publication, never the universe used to redact private references.
      if (scopePaths && !scopePaths.has(record.sourcePath)) return false;
      // Inventory history records describe writes, not current stocks. Keep
      // them out of both the table and publication unless explicitly requested.
      if (options.includeInventoryHistory !== true && isInventoryHistory(record)) return false;
      if (!record.sourcePath) {
        skipped.push({ sourcePath: "", reason: "missing sourcePath" });
        return false;
      }
      if (isAgentLedgerPath(record.sourcePath) || isPrivateRecord(record)) {
        skipped.push({ sourcePath: record.sourcePath, reason: "private note" });
        return false;
      }
      if (!includeExports && (record.managedExport || isManagedExportPath(record.sourcePath))) {
        skipped.push({ sourcePath: record.sourcePath, reason: "managed export copy" });
        return false;
      }
      // Share blocks structured records that point at a private source. A stock
      // title may reveal part of that source even when the relation is removed.
      if (record.kind === "inventory" && ["plasmidPath", "plasmid-path"].some(key =>
        stringList(record.frontmatter[key]).some(ref => isPrivateReference(ref, privacy) || isPrivateReference(record.resolvedReferences?.[ref], privacy)))) {
        skipped.push({ sourcePath: record.sourcePath, reason: PRIVATE_CONTENT_SKIP_REASON });
        registerPrivateReference(record, privacy);
        return false;
      }
      const privateName = privateIdentityInRecord(record, privacy);
      if (privateName) return skipPrivate(record, `its name refers to private note ${privateName}`);
      const id = pathGuard && readMolBioId(record.frontmatter);
      if (id && pathGuard.guard(id) !== id) return skipPrivate(record);
      if (record.kind || includeUnclassified) return true;
      skipped.push({ sourcePath: record.sourcePath, reason: "not a recognized MolBio/team record" });
      return false;
    })();
    if (include) candidates.push(record);
    yield { completed: ++completed, total };
  }
  candidates.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));

  // Ambiguous registered identities must be repaired, never given order-dependent paths.
  const registeredIds = new Set();
  for (const record of normalized) {
    // Managed package copies retain their source ID but do not own that identity.
    if (record.managedExport || isManagedExportPath(record.sourcePath)) continue;
    const id = readMolBioId(record.frontmatter);
    if (!id) continue;
    if (registeredIds.has(id)) throw new Error("Duplicate MolBio IDs; repair the records and preview again.");
    registeredIds.add(id);
  }
  const pathCounts = new Map();
  const planned = [];
  for (const record of candidates) {
    const [directory, pageType] = routeForKind(record.kind);
    const preferredId = readMolBioId(record.frontmatter)
      || basenameWithoutExtension(record.sourcePath);
    const sequences = readOrLeaveOut(record, () => {
      const properties = sequenceProperties(record.frontmatter, includeSequences);
      // Replacing an identifier would silently change the identity and all
      // incoming links. Omit the page before it can become a link destination.
      return properties.label(preferredId) === preferredId ? properties
        : skipPrivate(record, "its identifier contains withheld sequence data");
    });
    if (!sequences) continue;
    const baseSlug = slugify(preferredId) || slugify(basenameWithoutExtension(record.sourcePath)) || "record";
    const basePath = `${directory}/${baseSlug}.md`;
    const seen = pathCounts.get(basePath) ?? 0;
    pathCounts.set(basePath, seen + 1);
    const relativePath = seen === 0
      ? basePath
      : `${directory}/${baseSlug}-${stableTextHash(record.sourcePath).slice(0, 8)}.md`;
    if (seen > 0 && readMolBioId(record.frontmatter)) {
      throw new Error("MolBio IDs produce the same page path; repair the IDs and preview again.");
    }
    if (seen > 0) warnings.push(`${record.sourcePath}: projection slug collision at ${basePath}; added a stable path suffix.`);
    planned.push({ ...record, pageType, relativePath, slug: relativePath.replace(/\.md$/i, ""), sequences });
    yield { completed: ++completed, total };
  }

  const resolver = buildResolver(planned);
  let pages = [];
  let shared = [];
  for (const record of planned) {
    const written = readOrLeaveOut(record, () => projectRecord(record, { profile, visibility, resolver, warnings, privacy, vaultFiles, includeSequences }));
    const keep = written && readOrLeaveOut(record, () => {
      // Decide on the page with sequences in place: withholding a quoted private
      // sequence must not turn a skipped note into a published one.
      const page = profile === "knowledge" && !includeSequences
        ? projectRecord(record, { profile, visibility, resolver, warnings: [], privacy, vaultFiles, includeSequences: true })
        : written;
      if (hasPublicFragmentEvidence(page.markdown) || hasPublicFragmentEvidence(written.markdown)) {
        const reason = "it contains internal fragment evidence";
        skipped.push({ sourcePath: page.sourcePath, reason });
        warnings.push(`Skipped ${page.sourcePath}: ${reason}.`);
        return false;
      }
      const archiveQuote = privateArchiveContentInText(page.markdown, privacy);
      // Share's rule: any whole-word copy counts, wherever else it appears,
      // except a label this note links to the same destination as the private
      // note. Pages render image captions as text, so the note's source decides.
      const pageText = markdownPlainText(page.markdown, { mapped: false }).text;
      const publicReference = createPublicReferenceCheck(() => [record.body, JSON.stringify(record.frontmatter)], privacy.referenceLinks);
      const writtenText = publishedPrivacyText(page.markdown, { mapped: false }).text;
      // Share's published-text and whole-word policy applies to the complete
      // serialized page: YAML keys and source hashes leave the vault too.
      const identityCopy = privacy.identityMatcher.find(writtenText, identity => privateProseOccurs(writtenText, identity));
      const privateCopy = (text, render = false) => privacy.privateLineMatcher.find(text, line => privateProseOccurs(text, line) && !publicReference(line))
        ?? firstPrivateRun(text, privacy.privateRuns, (start, end) => publicReference(render
          ? markdownPlainText(text.slice(start, end), { mapped: false }).text : text.slice(start, end)));
      const found = privateCopy(pageText);
      const writtenCopy = writtenText !== pageText && privateCopy(writtenText, true);
      // The YAML decoder covers the generated JSON-subset front matter and
      // retained fences, including escaped values and nested mapping keys.
      // GBrain only needs scalar text; Share also requests source offsets.
      const yamlCopy = !found && !writtenCopy && !archiveQuote && !identityCopy
        && [...privacyYamlBodies(page.markdown, { mapped: false })].some(body => [...privacyYamlQuotedScalars(body.text)].some(value => {
          const text = publishedPrivacyText(value, { mapped: false }).text;
          return privateArchiveContentInText(value, privacy)
            || privacy.identityMatcher.find(text, identity => privateProseOccurs(text, identity))
            || privateCopy(text);
        }));
      if (!found && !writtenCopy && !archiveQuote && !identityCopy && !yamlCopy) return true;
      return skipPrivate(record);
    });
    if (keep) {
      pages.push(written);
      shared.push(record);
    }
    yield { completed: ++completed, total };
  }
  // The final privacy scan can withhold a previously planned page. Never leave
  // links to that page in the survivors, including pages rendered before it.
  // A changed link can make a line unreadable, which withholds one more page.
  for (let drawn = planned; shared.length !== drawn.length;) {
    drawn = shared;
    const finalResolver = buildResolver(drawn);
    pages = [];
    shared = [];
    for (const record of drawn) {
      const page = readOrLeaveOut(record, () => projectRecord(record, { profile, visibility, resolver: finalResolver, warnings, privacy, vaultFiles, includeSequences }));
      if (page) {
        pages.push(page);
        shared.push(record);
      }
      yield { completed: ++completed, total };
    }
  }
  if (pathGuard) for (const page of pages) slugs.add(page.slug);
  for (const page of pages) {
    if (pathGuard) guardPagePaths(page, pathGuard);
    if (hasPublicFragmentEvidence(page.markdown)) {
      throw new Error(`GBrain projection blocked: ${page.sourcePath} still contains internal fragment evidence.`);
    }
    // The guard reads every page: the async builder may give the window a turn between pages.
    if (pathGuard) yield { completed, total };
  }
  const redactionCount = pages.reduce((sum, page) => sum + page.redactions.length, 0);
  const omittedFieldCount = pages.reduce((sum, page) => sum + page.omittedFields.length, 0);

  return {
    schemaVersion: MOLBIO_GBRAIN_SCHEMA_VERSION,
    packName: MOLBIO_GBRAIN_PACK_NAME,
    profile,
    visibility,
    pages,
    skipped,
    warnings: unique(warnings),
    stats: {
      inputRecords: records.length,
      projectedPages: pages.length,
      skippedRecords: skipped.length,
      privateNameSkips: skipped.filter((item) => item.reason.startsWith("its name refers to private note ")).length,
      privateContentSkips: skipped.filter((item) => item.reason === PRIVATE_CONTENT_SKIP_REASON).length,
      redactions: redactionCount,
      omittedFields: omittedFieldCount,
      byType: countBy(pages, (page) => page.pageType),
    },
  };
}

function decodePagePathText(source) {
  let text = source, starts, ends;
  function decode(pattern, reading, percent = false) {
    const from = starts, to = ends;
    let cursor = 0;
    const copy = (end) => {
      while (cursor < end) {
        starts.push(from?.[cursor] ?? cursor);
        ends.push(to?.[cursor] ?? cursor + 1);
        cursor++;
      }
    };
    text = text.replace(pattern, (raw, ...args) => {
      const value = reading(raw, ...args);
      if (value === raw) return raw;
      if (!cursor) { starts = []; ends = []; }
      copy(args.at(-2));
      for (const char of value) {
        // Each decoded UTF-8 code point consumes its own bytes of the run.
        const width = percent ? 3 * Buffer.byteLength(char) : raw.length;
        for (let i = 0; i < char.length; i++) {
          starts.push(from?.[cursor] ?? cursor);
          ends.push(to?.[cursor + width - 1] ?? cursor + width);
        }
        if (percent) cursor += width;
      }
      if (!percent) cursor += raw.length;
      return value;
    });
    if (cursor) copy(from?.length ?? source.length);
  }
  if (text.includes("&")) decode(MARKDOWN_REFERENCE, markdownReference);
  if (text.includes("%")) decode(/(?:%[0-9a-f]{2})+/gi, raw => {
    try { return decodeURIComponent(raw); } catch { return raw; }
  }, true);
  return { text: text.replace(/\\/g, "/"), starts, ends };
}

function compactPathAlternation(paths, flexible) {
  const sorted = [...new Set(paths)].sort((a, b) => b.length - a.length);
  const join = branches => branches.length === 1 ? branches[0] : `(?:${branches.join("|")})`;
  const suffix = (path, start) => {
    const escaped = escapeRegExp(path.slice(start));
    return flexible.has(path) ? escaped.replaceAll("/", "/(?:\\./)*") : escaped;
  };
  const unfactored = (group, start) => join(group.map(path => suffix(path, start)));
  function factor(group, start) {
    if (group.length === 1) return suffix(group[0], start);
    // Bound recursion for unusually long common prefixes.
    if (start === 256) return unfactored(group, start);
    const branches = new Map();
    for (const path of group) {
      const char = path[start] ?? "";
      // Leave Unicode case folding and alternative order to the regexp engine.
      if (char.charCodeAt(0) > 127) return unfactored(group, start);
      const key = char.toLowerCase();
      const entries = branches.get(key);
      if (entries) entries.push(path);
      else branches.set(key, [path]);
    }
    return join([...branches].map(([char, entries]) => {
      if (!char) return ""; // The shorter path follows its longer variants.
      // Dot segments can change how much a branch consumes. Keep their original ordering.
      if (char === "/" && entries.some(path => flexible.has(path))) return unfactored(entries, start);
      return escapeRegExp(char) + factor(entries, start + 1);
    }));
  }
  return factor(sorted, 0);
}

function finalPrivatePathGuard(privateRecords, publicRecords, { vaultRoots, vaultPaths = [] }, slugs) {
  const forms = path => /\.md$/i.test(path) ? [path, path.slice(0, -3)] : [path];
  const key = path => path.replace(/\\/g, "/").toLowerCase();
  const roots = [...new Set(vaultRoots?.map(root => root.replace(/\\/g, "/").replace(/\/+$/, "")))];
  const privatePaths = privateRecords.flatMap(({ sourcePath }) => {
    if (!/\.md$/i.test(sourcePath) || sourcePath.includes(":") || isAgentLedgerPath(sourcePath)) return [];
    const { text } = decodePagePathText(sourcePath);
    return [...(sourcePath.includes("/") ? forms(text) : [text]), ...roots.flatMap(root => forms(`${root}/${text}`))];
  });
  if (!privatePaths.length) return;
  // Keep an already-public longer path even when written with a dot segment.
  const pattern = (paths, alternatives = new Set()) => new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${compactPathAlternation(paths, alternatives)})(?![\\p{L}\\p{N}_/]|\\.[\\p{L}\\p{N}])`, "giu");
  const privatePattern = pattern(privatePaths);
  const privateFiles = new Set(privateRecords.map(({ sourcePath }) => key(sourcePath)));
  const publicFiles = new Set(publicRecords.map(({ sourcePath }) => sourcePath));
  for (const path of vaultPaths) if (!privateFiles.has(key(normalizeVaultPath(path)))) publicFiles.add(path);
  const publicForms = [...publicFiles].flatMap(forms);
  const publicPaths = new Set(publicForms.map(key));
  const alternatives = publicForms.map(path => decodePagePathText(path).text)
    .filter(path => [...path.matchAll(privatePattern)].some(match => match[0].length < path.length));
  const publicAlternatives = new Set(alternatives.map(key));
  const matches = alternatives.length ? pattern(privatePaths.concat(alternatives), new Set(alternatives)) : privatePattern;
  const rootPrefixes = roots.map(root => key(root) + "/");
  let slugPattern;
  function guard(source) {
    // Every private form holds a "/" or ends in ".md"; a string can spell neither without one of these.
    if (!/[/\\%&]|\.md/i.test(source)) return source;
    const { text, starts, ends } = decodePagePathText(source);
    let output = "", cursor = 0, slugMatches;
    for (const match of text.matchAll(matches)) {
      const [path] = match;
      const at = match.index, after = at + path.length;
      if (publicAlternatives.has(key(path).replace(/\/(?:\.\/)+/g, "/"))) continue;
      if (slugs.size && slugPattern === undefined) {
        const relevant = [...slugs].filter(slug => slug.search(privatePattern) >= 0);
        slugPattern = relevant.length ? pattern(relevant) : null;
      }
      if (slugPattern && (slugMatches ??= [...text.matchAll(slugPattern)])
        .some(slug => slug.index <= at && after <= slug.index + slug[0].length)) continue;
      if (!path.includes("/") && text[at - 1] === "/") {
        const prefix = text.slice(0, at);
        if (!rootPrefixes.some(root => key(prefix).endsWith(root)) && !/obsidian:\/\/vault\/[^/?#]*\/$/i.test(prefix)) continue;
      }
      let start = starts?.[at] ?? at, end = ends?.[after - 1] ?? after;
      if (publicPaths.has(key(source.slice(start, end)))) continue;
      if (text.slice(at - 2, at) === "[[") {
        const close = /^(?:[|#][^\]]*)?\]\]/.exec(text.slice(after));
        if (close) {
          const open = at - (text[at - 3] === "!" ? 3 : 2);
          start = starts?.[open] ?? open;
          end = ends?.[after + close[0].length - 1] ?? after + close[0].length;
        }
      }
      if (start < cursor) continue;
      output += source.slice(cursor, start) + "[private reference omitted]";
      cursor = end;
    }
    return cursor ? output + source.slice(cursor) : source;
  }

  const maxPathParts = publicForms.reduce((max, path) => Math.max(max, path.split(".").length), 1);
  function guardLabel(label) {
    const parts = label.split(".");
    const output = [];
    for (let start = 0; start < parts.length;) {
      let end = Math.min(start + maxPathParts, parts.length);
      for (; end > start + 1; end--) {
        const path = parts.slice(start, end).join(".");
        if (publicPaths.has(key(path))) {
          output.push(path);
          break;
        }
      }
      if (end === start + 1) output.push(guard(parts[start]));
      start = end;
    }
    return output.join(".");
  }
  return { guard, guardLabel };
}

function guardPagePaths(page, { guard, guardLabel }) {
  const lines = page.markdown.split("\n");
  const frontmatterEnd = lines.indexOf("---", 1);
  let sequenceProperties = false;
  const markdown = lines.map((line, index) => {
    if (index === 0 || index === frontmatterEnd) return line;
    if (index > frontmatterEnd) {
      if (line.startsWith("## ")) sequenceProperties = line === "## Sequence properties";
      const property = sequenceProperties && /^(- \*\*)(.*?)(:\*\* .*)$/.exec(line);
      return property ? property[1] + guardLabel(property[2]) + guard(property[3]) : guard(line);
    }
    const valueAt = line.indexOf(": ") + 2;
    let changed = false;
    const rewrite = text => {
      const next = guard(text);
      changed ||= next !== text;
      return next;
    };
    const value = JSON.parse(line.slice(valueAt), (_, entry) => {
      if (typeof entry === "string") return rewrite(entry);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const keys = new Set(Object.keys(entry));
        return Object.fromEntries(Object.entries(entry).map(([key, value]) => {
          const rewritten = rewrite(key);
          if (key === rewritten) return [key, value];
          // A private key can redact to the same name as another entry.
          let name = rewritten;
          for (let suffix = 2; keys.has(name); suffix++) name = `${rewritten} (${suffix})`;
          keys.add(name);
          return [name, value];
        }));
      }
      return entry;
    });
    return changed ? line.slice(0, valueAt) + JSON.stringify(value) : line;
  }).join("\n");
  const title = guard(page.title);
  const kind = guard(page.kind) === page.kind ? page.kind : "note";
  if (markdown === page.markdown && title === page.title && kind === page.kind) return;
  Object.assign(page, { markdown, title, kind, contentHash: stableTextHash(markdown) });
  if (!page.redactions.includes("private reference")) page.redactions.push("private reference");
}

function sequenceSummary(sequence) {
  const value = sequence.replace(/[^A-Za-z*]/g, "").toUpperCase();
  return `[Sequence withheld: ${value.length} residues; SHA-256 ${createHash("sha256").update(value).digest("hex")}]`;
}

// Explicit sequence properties can hold short oligos, but a settings object
// is still an object. Only residue-valued scalars receive a summary.
function residueSummary(value) {
  return typeof value === "string" && /^[A-Za-z*\s\d.-]+$/.test(value) && /[A-Za-z]/.test(value)
    ? sequenceSummary(value) : null;
}

// A FASTA scalar can contain several wrapped, gapped proteins. Never count
// descriptions as residues or publish an unrecognized row unchanged.
function fastaSummary(value) {
  const rows = value.replace(/^[ \t]*;[^\r\n]*/gm, "")
    .split(/^[ \t]*>[^\r\n]*/m).filter(row => row.trim());
  return rows.length ? rows.map(row => residueSummary(row) ?? "[Sequence withheld]").join("\n")
    : "[Sequence withheld]";
}

function sequenceValueSummary(value) {
  if (typeof value === "string" && /^[ \t]*>/m.test(value)) return fastaSummary(value);
  return residueSummary(value);
}

const WITHHELD_SUMMARY_BLOCK = /^(?:\[Sequence withheld(?:: \d+ residues; SHA-256 [0-9a-f]{64})?\](?:\r?\n)?)+$/;
const ALIGNMENT_FASTA_LANG = /^(?:fasta|aligned-fasta|afa)$/i;
const ALIGNMENT_CLUSTAL_LANG = /^(?:clustalw?|aln)$/i;
const ALIGNMENT_STOCKHOLM_LANG = /^(?:stockholm|sto)$/i;

// Saved MSA reports repeat the alignment in interleaved Clustal blocks.
// Reassemble each row before hashing, omitting the conservation lines.
function clustalSummary(value) {
  const rows = new Map();
  for (const line of value.split(/\r?\n/)) {
    if (!line.trim() || /^[ \t][ *:.\t]+$/.test(line) || (!rows.size && /^(?:CLUSTAL|MUSCLE|Kalign)\b/i.test(line))) continue;
    const match = /^\s*(\S+)\s+([A-Za-z*.-]+)(?:\s+\d+)?\s*$/.exec(line);
    if (!match) return "[Sequence withheld]";
    const [, name, chunk] = match;
    rows.set(name, (rows.get(name) ?? "") + chunk);
  }
  return [...rows.values()].map(sequenceSummary).join("\n") || "[Sequence withheld]";
}

// Reassemble Stockholm alignment rows while dropping annotation markup lines.
function stockholmSummary(value) {
  const rows = new Map();
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "//" || trimmed.startsWith("#")) continue;
    const match = /^\s*(\S+)\s+([A-Za-z*.-]+)\s*$/.exec(line);
    if (!match) return "[Sequence withheld]";
    const [, name, chunk] = match;
    rows.set(name, (rows.get(name) ?? "") + chunk);
  }
  return [...rows.values()].map(sequenceSummary).join("\n") || "[Sequence withheld]";
}

function alignmentFenceSummary(language, contents) {
  if (ALIGNMENT_FASTA_LANG.test(language)) return fastaSummary(contents);
  if (ALIGNMENT_STOCKHOLM_LANG.test(language)) return stockholmSummary(contents);
  if (ALIGNMENT_CLUSTAL_LANG.test(language)) {
    if (/^[ \t]*>/m.test(contents)) return fastaSummary(contents);
    if (/^[ \t]*#[ \t]*STOCKHOLM\b/im.test(contents)) return stockholmSummary(contents);
    return clustalSummary(contents);
  }
  return null;
}

// Marked raw sequence fields in YAML never leak verbatim on non-residue characters.
function markedSequenceSummary(value, fieldKey = "") {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /^(?:true|false|null|~|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)$/i.test(trimmed)) return null;
  if (WITHHELD_SUMMARY_BLOCK.test(trimmed)) return null;
  if (/clustal/i.test(fieldKey) || /^[ \t]*CLUSTAL\b/im.test(value)) return clustalSummary(value);
  if (/stockholm/i.test(fieldKey) || /^[ \t]*#[ \t]*STOCKHOLM\b/im.test(value)) return stockholmSummary(value);
  return sequenceValueSummary(value) ?? "[Sequence withheld]";
}

// Parse optional YAML anchor (&name) and explicit tag (!tag, !!str, !<uri>) prefixes in either order.
function parseYamlNodeProps(raw) {
  let rest = raw;
  let anchor = null;
  let tag = null;
  while (true) {
    const match = /^(?:(&[^\s,\[\]{}]+)|(![<][^>\r\n]+[>]|![^\s,\[\]{}]*))(?:[ \t]+|$)/.exec(rest);
    if (!match) break;
    if (match[1]) {
      if (anchor) break;
      anchor = match[1];
    } else if (match[2]) {
      if (tag) break;
      tag = match[2];
    }
    rest = rest.slice(match[0].length);
  }
  return { anchor, tag, rest, prefixLength: raw.length - rest.length };
}

// Strip an exact CommonMark blockquote nesting depth so bare ">" blank lines continue
// blockquoted block scalars while deeper ">" markers (such as FASTA headers) stay intact.
function stripBlockquotePrefix(line, depth) {
  if (depth === 0) return line;
  let rest = line;
  for (let i = 0; i < depth; i++) {
    const match = /^[ \t]*>[ \t]?/.exec(rest);
    if (!match) return null;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

const PROTEIN_FENCE = /^(?:protein|peptide|amino[-_ ]?acids?|faa)$/i;
const RAW_FENCE = /^(?:sequence|dna|rna|fastq|fq|fna|genbank)$/i;

function fenceLanguage(info) {
  const label = info.trim().replace(/^\{\.?/, "").replace(/^molbio[-_]/i, "");
  return (/^amino acids?\b/i.exec(label)?.[0] ?? label.split(/[\s{}]/, 1)[0])
    .replace(/^(protein|peptide|dna|rna)[-_]?sequence$/i, "$1").toLowerCase();
}

// A plural or suffixed label such as "sequences", "dna-oligo", "rna_guide",
// "fasta-protein" or "sequences-primers" can mark a sequence block of its base
// kind. The same shapes also name commands and documents ("rna-seq",
// "sequence-diagram", "dna-protocol"), so such a block is published only when
// it clearly holds no sequence; anything else is withheld as under the base
// label. A base label with only separators ("dna-", "sequence_") is the base.
const SUFFIXED_SEQUENCE_FENCE = /^(sequence|dna|rna|fasta|fastq|protein|peptide)(?:s|s?[-_.].+)$/;
const SEPARATED_SEQUENCE_FENCE = /^(sequence|dna|rna|fasta|fastq|protein|peptide)[-_.]+$/;
// Residue letters are the IUPAC amino-acid and nucleotide codes except J and
// O, which standard residues do not use. Six residues make a sequence token,
// the length this file uses to match a withheld value inside other text.
const SUFFIXED_FENCE_MINIMUM = 6;
const SUFFIXED_FENCE_UPPER = "A-IK-NP-Z";
const SUFFIXED_FENCE_RESIDUES = SUFFIXED_FENCE_UPPER + SUFFIXED_FENCE_UPPER.toLowerCase();
const SUFFIXED_FENCE_RESIDUE_ROW = new RegExp(`^[\\s${SUFFIXED_FENCE_RESIDUES}*.~-]*[${SUFFIXED_FENCE_RESIDUES}][\\s${SUFFIXED_FENCE_RESIDUES}*.~-]*$`);
const SUFFIXED_FENCE_RESIDUE_WORD = new RegExp(`^[${SUFFIXED_FENCE_RESIDUES}]+$`);
const SUFFIXED_FENCE_PROTEIN_WORD = new RegExp(`^[${SUFFIXED_FENCE_UPPER}]{${SUFFIXED_FENCE_MINIMUM},}$`);
const SUFFIXED_FENCE_RESIDUE_RUN_ROW = new RegExp(`^[${SUFFIXED_FENCE_RESIDUES}]{${SUFFIXED_FENCE_MINIMUM},}$`);
// A row label that names a sequence: "peptide:", "tag:", "F1:", "helix1 =".
const SUFFIXED_FENCE_SEQUENCE_LABEL_ROW = /^(?:peptide|protein|seq|sequence|primer|oligo|fwd|rev|forward|reverse|f|r|insert|tag|linker|guide|sgrna|grna|probe|site|adapter|sbjct|epitope|motif|helix)s?[-_ ]?\d*\s*[:=]\s*(\S.*)$/i;

function sequenceFenceLanguage(info) {
  const label = fenceLanguage(info);
  const bare = SEPARATED_SEQUENCE_FENCE.exec(label)?.[1];
  if (bare) return { language: bare, suffixed: false };
  const base = SUFFIXED_SEQUENCE_FENCE.exec(label)?.[1];
  return { language: base ?? label, suffixed: base !== undefined };
}

// A suffixed block may hold sequence unless no line has a residue run. Each
// line first loses 5'/3' ends, numbering and gap marks between residues.
// - A row of letters after a FASTA header (">" or ";") is sequence at any
//   length, J and O included, and the header's own text is scanned like any
//   other line.
// - A row of only residues, spaces and gap marks with 12 or more residues, or
//   a row that is one run of six or more residues in any case, is sequence.
// - Otherwise the line and all its residue-only words joined are scanned for
//   a DNA or RNA run of six or more, an upper-case word of six or more
//   residues, or a longer run with a protein shape. Labels, option dashes,
//   digits inside words and other punctuation end a run.
// - Consecutive residue rows are also read joined, as one wrapped sequence.
function suffixedFenceMayHoldSequence(contents) {
  let afterHeader = false;
  let wrapped = [];
  const wrappedMayHoldSequence = () => {
    const rows = wrapped;
    wrapped = [];
    return rows.length > 1 && suffixedFenceRowMayHoldSequence(rows.join(""));
  };
  for (const raw of contents.split(/\r\n?|\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (wrappedMayHoldSequence()) return true;
      continue;
    }
    // A FASTA header or comment is scanned like any other line after its marker.
    const header = /^[>;]/.test(trimmed);
    const bare = trimmed.replace(/^[>;]+/, "")
      .replace(/[53]\s*['\u2032\u2019]+\s*-?|-?\s*[53]\s*['\u2032\u2019]+/g, " ")
      .replace(/(?<=^|\s)\d+(?=\s|$)/g, " ");
    const residueRow = SUFFIXED_FENCE_RESIDUE_ROW.test(bare);
    // After a header, any row of letters counts, J and O included.
    if (afterHeader && !header && /^[\sA-Za-z*.~-]*[A-Za-z][\sA-Za-z*.~-]*$/.test(bare)) return true;
    afterHeader = header;
    if (residueRow && !header) wrapped.push(bare.trim());
    else if (wrappedMayHoldSequence()) return true;
    // A sequence label followed by one run of residues counts like a row that is one run.
    const labelled = SUFFIXED_FENCE_SEQUENCE_LABEL_ROW.exec(bare.trim());
    if (labelled && suffixedFenceResidueRun(labelled[1])) return true;
    if (suffixedFenceRowMayHoldSequence(bare)) return true;
  }
  return wrappedMayHoldSequence();
}

// Text that is one run of residues at the minimum, in any case, once gap
// marks between residues and a trailing stop ("*") are dropped.
function suffixedFenceResidueRun(text) {
  return SUFFIXED_FENCE_RESIDUE_RUN_ROW.test(text.trim().replace(/(?<=[A-Za-z])[-.*~]+(?=[A-Za-z])/g, "").replace(/(?<=[A-Za-z])\*+$/, ""));
}

// One line of a suffixed block, or consecutive residue rows joined.
function suffixedFenceRowMayHoldSequence(bare) {
  const residueRow = SUFFIXED_FENCE_RESIDUE_ROW.test(bare);
  if (residueRow && (bare.match(/[A-Za-z]/g)?.length ?? 0) >= 12) return true;
  // A whole row that is one run of residues counts at the minimum, in any case.
  if (suffixedFenceResidueRun(bare)) return true;
  const line = bare
    .replace(/(?<=[A-Za-z])[-.*~]+(?=[A-Za-z])/g, "")
    .replace(/(^|\s)-+(?=[A-Za-z])/g, "$1! ")
    .replace(/\d+/g, "!")
    .replace(/[^A-Za-z!\s-]+/g, "!");
  if (!/[A-Za-z]/.test(line)) return false;
  const joined = line.split(/\s+/).filter(word => SUFFIXED_FENCE_RESIDUE_WORD.test(word)).join("");
  for (const text of [line, joined]) {
    for (const _ of biologicalSequenceRuns(text, undefined, SUFFIXED_FENCE_MINIMUM, false)) return true;
  }
  for (const word of [...line.split(/[^A-Za-z]+/), joined]) {
    if (!word) continue;
    if (SUFFIXED_FENCE_PROTEIN_WORD.test(word)) return true;
    for (const run of biologicalSequenceRuns(word.toUpperCase(), () => "plain", SUFFIXED_FENCE_MINIMUM, true)) {
      if (run.kind === "protein") return true;
    }
  }
  return false;
}

function sequenceFence(language) {
  return PROTEIN_FENCE.test(language) || RAW_FENCE.test(language)
    || ALIGNMENT_FASTA_LANG.test(language) || ALIGNMENT_CLUSTAL_LANG.test(language) || ALIGNMENT_STOCKHOLM_LANG.test(language);
}

function markedFenceSummary(language, contents) {
  if (language === "sequence" && contents.trim() && contents.split("\n").every(line =>
    !line.trim() || /^\s*(?:name|showEnzymes|fontSize|showFeatures|showTranslation|showRuler|lineWidth|basesPerLine)\s*:/i.test(line))) {
    // A display configuration can be a complete sequence block on its own.
    return null;
  }
  if (PROTEIN_FENCE.test(language)) {
    // A saved protein block has a metadata header followed by a separator.
    // Summarize only the payload and omit the header, just as for FASTA.
    const separator = /^[ \t]*---[ \t]*$/m.exec(contents);
    if (separator) contents = contents.slice(separator.index + separator[0].length);
  }
  if (language === "genbank") {
    contents = /^[ \t]*ORIGIN\b[^\n]*\n([\s\S]*?)(?:^[ \t]*\/\/|$(?![\s\S]))/im.exec(contents)?.[1] ?? "";
  }
  if (/^(?:fastq|fq)$/.test(language)) {
    const lines = contents.trim().split("\n"), rows = [];
    for (let i = 0; i < lines.length; i += 4) {
      if (!lines[i].trimStart().startsWith("@") || !lines[i + 2]?.trimStart().startsWith("+") || !lines[i + 3]) {
        return "[Sequence withheld]";
      }
      rows.push(residueSummary(lines[i + 1]) ?? "[Sequence withheld]");
    }
    return rows.join("\n");
  }
  return alignmentFenceSummary(language, contents) ?? sequenceValueSummary(contents) ?? "[Sequence withheld]";
}

function withholdSequenceFences(text, redactions) {
  if (!/`{3,}|~{3,}/.test(text)) return text;
  for (const range of fencedCodeRanges(text).reverse()) {
    const { language, suffixed } = sequenceFenceLanguage(range.info);
    // Alignment and Sanger reports write the consensus as a text or bare fence under its own heading.
    const consensus = (language === "text" || language === "")
      && /(?:^|\n)[ >\t]*#{1,6}[ \t]+Consensus(?:\s+Sequence\b[^\r\n]*|\s+#+)?[ \t]*(?:\r?\n[ >\t]*)*$/i.test(text.slice(0, range.start));
    if (!consensus && !sequenceFence(language)) continue;
    const lines = range.unwrapped.trimEnd().split(/\r\n?|\n/);
    const contents = lines.slice(1, range.closed ? -1 : undefined).join("\n");
    if (suffixed && !suffixedFenceMayHoldSequence(contents)) continue;
    const summary = markedFenceSummary(language, contents);
    if (summary === null) continue;
    if (suffixed) redactions?.push("possible sequence in a code block");
    const original = text.slice(range.start, range.end);
    const [, prefix, fence] = /^([^~`]*)(`{3,}|~{3,})/.exec(original);
    const continuation = prefix.replace(/[^>\t]/g, " ");
    const block = [prefix + fence + language, ...summary.split("\n").map(line => continuation + line), continuation + fence].join("\n");
    text = text.slice(0, range.start) + block + (original.match(/(?:\r\n?|\n)$/)?.[0] ?? "") + text.slice(range.end);
  }
  // A pasted example can be inside another code block or indented beyond
  // CommonMark's fence grammar. Its literal contents are still published.
  const markers = /^([ \t>]*)(`{3,}|~{3,})([^\r\n]*)(?:\r\n?|\n|$)/gm;
  let match, cursor = 0;
  const chunks = [];
  while ((match = markers.exec(text))) {
    const [, prefix, fence, info] = match, { language, suffixed } = sequenceFenceLanguage(info);
    if (!sequenceFence(language)) continue;
    const close = new RegExp("^[> \\t]*" + fence[0] + "{" + fence.length + ",}[ \\t]*$", "gm");
    close.lastIndex = markers.lastIndex;
    const end = close.exec(text);
    const depth = (prefix.match(/>/g) ?? []).length;
    const contents = text.slice(markers.lastIndex, end?.index).split(/\r\n?|\n/)
      .map(line => (stripBlockquotePrefix(line, depth) ?? line).trimStart()).join("\n");
    markers.lastIndex = end ? close.lastIndex : text.length;
    if (WITHHELD_SUMMARY_BLOCK.test(contents.trim())) continue;
    if (suffixed && !suffixedFenceMayHoldSequence(contents)) continue;
    const summary = markedFenceSummary(language, contents);
    if (summary === null) continue;
    if (suffixed) redactions?.push("possible sequence in a code block");
    chunks.push(text.slice(cursor, match.index), prefix + fence + language + "\n",
      ...summary.split("\n").map(line => prefix + line + "\n"), prefix + fence);
    cursor = markers.lastIndex;
  }
  return cursor ? chunks.join("") + text.slice(cursor) : text;
}

/** Where a quoted or bracketed YAML value that opens at `from` closes, or -1. */
function yamlValueEnd(text, from) {
  let depth = 0;
  for (const token of text.slice(from).matchAll(/'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|[\[\]{}]/g)) {
    if (token[0] === "[" || token[0] === "{") depth++;
    else if (token[0] === "]" || token[0] === "}") depth--;
    if (!depth) return from + token.index + token[0].length;
  }
  return -1;
}

// The line reader pairs quotes from the left. A quoted phrase that holds a
// colon can therefore hide a sequence label further along the line, as in
// `don't "Note: v2" seq: "..."`. This pass pairs no quotes to find a label:
// every colon after the first one behind a quote mark is checked for one, and
// the value after it is searched for residue runs. Only the runs are replaced,
// so a value without sequence, and the text around one, stay as written.
function withholdHiddenLabelSequences(text) {
  if (!/["']/.test(text)) return text;
  // Summaries already written hold a colon and letters of their own.
  const source = text.replace(/\[Sequence withheld[^\]\r\n]*\]/g, summary => "=".repeat(summary.length));
  const lines = [...source.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)];
  const aliased = sequenceAliasNames(source, lines);
  const spans = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index][1];
    const starts = hiddenSequenceLabelEnds(line);
    if (aliased.size) for (const anchor of line.matchAll(/(?<=^|[\s,[{(:])&([^\s,[\]{}]+)(?=[ \t]|$)/g)) {
      if (aliased.has(anchor[1])) starts.push(anchor.index + anchor[0].length);
    }
    for (const start of starts.sort((a, b) => a - b)) {
      const from = lines[index].index + start, end = labelledValueEnd(source, lines, index, start);
      const last = spans.at(-1);
      if (last && from <= last.end) last.end = Math.max(last.end, end);
      else spans.push({ start: from, end });
    }
  }
  let shared = "", cursor = 0;
  for (const { start, end } of spans) for (const run of labelledResidueRuns(source.slice(start, end))) {
    shared += text.slice(cursor, start + run.start) + sequenceSummary(run.value);
    cursor = start + run.end;
  }
  return shared + text.slice(cursor);
}

function hiddenSequenceLabelEnds(line) {
  const quote = line.search(/["']/);
  const hidden = quote < 0 ? -1 : line.indexOf(":", quote);
  return hidden < 0 ? [] : sequenceLabelEnds(line).filter(end => end > hidden + 1);
}

/** Offsets just after each colon on a line that ends a sequence label. The
 * label is read from the words since the colon before it, whatever quotes or
 * punctuation stand between them. */
function sequenceLabelEnds(line) {
  const ends = [];
  for (let from = 0, at = line.indexOf(":"); at >= 0; from = at + 1, at = line.indexOf(":", from)) {
    const words = line.slice(from, at).replace(/[^\p{L}\p{N}_.-]+/gu, " ").trim();
    const last = words.slice(words.lastIndexOf(" ") + 1);
    if (isRawSequenceField(last) || isRawSequenceField(words)) ends.push(at + 1);
  }
  return ends;
}

/** The YAML aliases (`*name`) that sequence labels on any line point to. */
function sequenceAliasNames(text, lines) {
  const names = new Set();
  if (!text.includes("&") || !/:[ \t]*\*[^\s*]/.test(text)) return names;
  for (const [, line] of lines) {
    if (!line.includes("*")) continue;
    for (const end of sequenceLabelEnds(line)) {
      const alias = /^[ \t]*\*([^\s,[\]{}]+)/.exec(line.slice(end))?.[1];
      if (alias) names.add(alias);
    }
  }
  return names;
}

/** Where the value of a label that ends at column `start` of a line ends: past
 * the close of a quoted or bracketed value, then before the next `, key:` on
 * that line, or else with the indented lines below. A label with nothing after
 * it also owns a list at its own indent. */
function labelledValueEnd(text, lines, index, start) {
  const { 1: line, index: at } = lines[index];
  const props = parseYamlNodeProps(line.slice(start).trimStart());
  const open = at + line.length - props.rest.length;
  const from = Math.max(open, /^["'[{]/.test(props.rest) ? yamlValueEnd(text, open) : -1);
  let row = index;
  while (row + 1 < lines.length && lines[row + 1].index <= from && lines[row + 1][0]) row++;
  let end = lines[row].index + lines[row][1].length;
  const entry = /[,;}\])][\\"'\p{L}\p{N}_. \t-]*:/u.exec(text.slice(from, end));
  if (entry) return from + entry.index;
  const quote = /^(?:[ \t]*>[ \t]?)+/.exec(line)?.[0] ?? "";
  const depth = quote.split(">").length - 1;
  const indent = /^[ \t]*/.exec(line.slice(quote.length))[0].length;
  const opens = /^(?:[|>][\d+-]*[ \t]*)?(?:#.*)?$/.test(props.rest);
  for (row++; row < lines.length; row++) {
    const next = lines[row][1], part = stripBlockquotePrefix(next, depth) ?? next;
    if (!part.trim()) continue;
    // A quote marker on only one of the two lines does not end the value.
    const column = Math.max(...[part, next.replace(/^(?:[ \t]*>[ \t]?)+/, "")].map(row => /^[ \t]*/.exec(row)[0].length));
    if (column <= indent && !(opens && column === indent && /^[ \t]*-(?:[ \t]|$)/.test(part))) break;
    end = lines[row].index + lines[row][1].length;
  }
  return end;
}

const NUCLEOTIDE_WORD = /^[ACGTUN]+$/i;
const UPPER_RESIDUE_WORD = new RegExp(`^[${SUFFIXED_FENCE_UPPER}]+$`);

/** Residue runs in text that follows a sequence label: neighbouring words of
 * residue letters, joined over spaces, line breaks, numbering and gap marks. */
function labelledResidueRuns(text) {
  const runs = [];
  let words = [];
  const flush = () => {
    if (!words.length) return;
    const before = text.slice(Math.max(0, words[0].start - 16), words[0].start);
    const after = text.slice(words.at(-1).end, words.at(-1).end + 16);
    // Whether the run is a whole value: it opens the text, its quotes, its list or its line and ends there too, and is no key.
    const whole = (words[0].start <= 16 && /^[\s\d.*~'\u2019-]*$/.test(before) || /(?:["'[:]|[\r\n][ \t>]*(?:-[ \t])?)[ \t\d.*~'\u2019-]*$/.test(before))
      && /^[ \t\d.*~\u2019-]*(?:["'\\\])},;\r\n]|$)(?!["']?[ \t]*:)/.test(after);
    const add = part => runs.push({ start: part[0].start, end: part.at(-1).end, value: part.map(word => word.text).join("") });
    if (labelledWordsAreSequence(words.map(word => word.text), whole)) add(words);
    else for (let from = 0; from < words.length;) {
      let to = from + 1;
      for (const kind of [NUCLEOTIDE_WORD, UPPER_RESIDUE_WORD]) {
        let reach = from;
        while (reach < words.length && kind.test(words[reach].text)) reach++;
        if (reach > to && labelledWordsAreSequence(words.slice(from, reach).map(word => word.text), false)) to = reach;
      }
      if (to > from + 1 || labelledWordsAreSequence([words[from].text], false)) add(words.slice(from, to));
      from = to;
    }
    words = [];
  };
  // The letter of an escape such as \n is not part of a word; one after \\ is.
  for (const match of text.matchAll(/(?<!(?<!\\)(?:\\\\)*\\)\p{L}+/gu)) {
    const residues = SUFFIXED_FENCE_RESIDUE_WORD.test(match[0]);
    if (words.length && !(residues && /^(?:[\s\d.*~>'\u2010-\u2015\u2019-]|\\[nrt])*$/.test(text.slice(words.at(-1).end, match.index)))) flush();
    if (residues) words.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  flush();
  return runs;
}

/** Whether neighbouring residue words read as sequence rather than prose. */
function labelledWordsAreSequence(words, whole) {
  const joined = words.join("");
  const nucleotides = words.every(word => NUCLEOTIDE_WORD.test(word)), upper = words.every(word => UPPER_RESIDUE_WORD.test(word));
  const even = words.length > 1 && words.every((word, at) => at === words.length - 1 ? word.length <= words[0].length : word.length === words[0].length);
  if (nucleotides || upper) {
    return joined.length >= (whole ? 3 : SUFFIXED_FENCE_MINIMUM)
      && (words.length === 1 || whole || nucleotides && upper || even || joined.length >= 12);
  }
  if (words.length > 1) return whole && even && joined.length >= 12;
  if (whole) return joined.length >= SUFFIXED_FENCE_MINIMUM;
  return [...biologicalSequenceRuns(joined.toUpperCase(), () => "plain", SUFFIXED_FENCE_MINIMUM, true)].some(run => run.kind === "protein");
}

function withholdSequences(text, redactions) {

  function withholdYamlSequences(text) {
    const replacements = new Map();
    for (const body of [{ text, originalOffset: at => at }, ...privacyYamlBodies(text)]) {
      const anchors = new Map();
      const replace = (start, end, replacementText) => {
        const origStart = body.originalOffset(start);
        const origEnd = body.originalOffset(end - 1) + 1;
        const existing = replacements.get(origStart);
        if (!existing || origEnd > existing.end) {
          replacements.set(origStart, { end: origEnd, text: replacementText });
        }
      };
      function withholdYamlSequenceValue(text, sequence, offset, initialFieldKey = "") {
        const scopes = [];
        const edits = new Map();
        const edit = (start, end, value) => start >= offset && end <= offset + text.length
          ? edits.set(start - offset, { end: end - offset, text: value }) : replace(start, end, value);
        let key = "";
        let fieldKey = initialFieldKey;
        let pendingAnchor = null;
        text.replace(/'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|!<[^>\r\n]+>|#[^\r\n]*|[\[\]{},:]|[^\[\]{},:'"#]+/g, (token, at) => {
          const value = token.trim();
          if (!value || value.startsWith("#")) return token;
          if (value === "[" || value === "{") {
            pendingAnchor = null;
            scopes.push({ array: value === "[", sequence, fieldKey });
            sequence = value === "[" && sequence;
          } else if (value === "]" || value === "}") {
            pendingAnchor = null;
            scopes.pop();
            sequence = false;
            fieldKey = "";
          } else if (value === ",") {
            pendingAnchor = null;
            const top = scopes.at(-1);
            sequence = Boolean(top?.array && top.sequence);
            fieldKey = top?.array ? top.fieldKey : "";
          } else if (value === ":") {
            pendingAnchor = null;
            fieldKey = key;
            sequence = Boolean(scopes.at(-1)?.sequence) || isRawSequenceField(key);
          } else {
            const quoted = /^["']/.test(value);
            const props = quoted ? { anchor: null, tag: null, rest: value, prefixLength: 0 } : parseYamlNodeProps(value);
            const anchor = props.anchor ?? pendingAnchor;
            if (!quoted && !props.rest) {
              if (props.anchor) pendingAnchor = props.anchor;
              return token;
            }
            pendingAnchor = null;
            const scalar = props.rest;
            const decoded = quoted ? [...privacyYamlQuotedScalars(scalar)][0] : scalar;
            key = decoded;
            const leading = token.length - token.trimStart().length;
            const scalarStart = offset + at + leading + props.prefixLength;
            const range = { value: decoded, start: scalarStart, end: scalarStart + scalar.length };
            if (anchor) anchors.set(anchor.slice(1), range);
            const aliased = !quoted ? /^\*([^\s]+)$/.exec(scalar) : null;
            const target = aliased ? anchors.get(aliased[1]) : range;
            const withheld = sequence && target && !/^(?:true|false|null|~)$/i.test(scalar)
              && markedSequenceSummary(target.value, fieldKey);
            if (withheld) {
              const summary = JSON.stringify(withheld);
              if (aliased && !target.withheld) edit(target.start, target.end, summary);
              target.withheld = true;
              edit(range.start, range.end, summary);
            }
          }
          return token;
        });
        for (const [start, replacement] of [...edits].sort((a, b) => b[0] - a[0])) {
          text = text.slice(0, start) + replacement.text + text.slice(replacement.end);
        }
        return text;
      }
      const parents = [];
      const lines = [...body.text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)];
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const quote = /^(?:[ \t]*>[ \t]?)+/.exec(line[1])?.[0] ?? "";
        const quoteDepth = (quote.match(/>/g) ?? []).length;
        const prefix = quote + /^[ \t]*(?:-[ \t]+)?/.exec(line[1].slice(quote.length))[0];
        const indent = /^[ \t]*/.exec(prefix.slice(quote.length))[0].length, list = prefix.includes("-");
        if (!line[1].trim()) continue;
        while (parents.length && (parents.at(-1).indent > indent || (parents.at(-1).indent === indent && !list))) parents.pop();
        const content = line[1].slice(prefix.length);
        const field = /^(("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:#]+?)[ \t]*:[ \t]*)(.*)$/.exec(content);
        const key = field && (/^["']/.test(field[2]) ? [...privacyYamlQuotedScalars(field[2])][0] : field[2].trim());
        const fieldKey = field ? key : (parents.at(-1)?.fieldKey ?? "");
        const sequence = parents.at(-1)?.sequence || (field && isRawSequenceField(key));
        let value = field ? field[3] : content;
        const leadingProps = parseYamlNodeProps(value);
        const valueAfterProps = leadingProps.rest.replace(/[ \t]*#.*$/, "").trim();
        if (field && !valueAfterProps) {
          // An unsupported bare tag must not turn its spelling into a payload.
          if (sequence && leadingProps.tag && !leadingProps.anchor) {
            const start = line.index + prefix.length + field[1].length;
            replace(start, start + value.length, JSON.stringify("[Sequence withheld]"));
          }
          parents.push({ indent, sequence, fieldKey });
          continue;
        }
        let start = line.index + prefix.length + (field?.[1].length ?? 0), end = line.index + line[1].length;
        let replacement;
        if (/^["'[{]/.test(leadingProps.rest)) {
          const close = yamlValueEnd(body.text, start + leadingProps.prefixLength);
          if (close >= 0) {
            end = close;
            value = body.text.slice(start, end);
          } else if (sequence) {
            while (index + 1 < lines.length && /^[ \t]+/.test(lines[index + 1][1])) {
              const next = lines[++index];
              end = next.index + next[1].length;
            }
            replace(start, end, JSON.stringify("[Sequence withheld]"));
            continue;
          }
        }
        const block = /^[|>][\d+-]*[ \t]*(?:#.*)?$/.exec(leadingProps.rest);
        const plainSequence = sequence && !block && !/^["'[{*]/.test(leadingProps.rest);
        if ((block && (sequence || leadingProps.anchor)) || plainSequence) {
          const parts = plainSequence ? [leadingProps.rest] : [];
          const pendingBlank = [];
          // Strip only the header's quote depth so blank ">" lines continue the scalar
          // while an indented ">" marker still opens a FASTA header line.
          while (index + 1 < lines.length) {
            const next = lines[index + 1];
            const part = stripBlockquotePrefix(next[1], quoteDepth);
            if (part === null) {
              if (pendingBlank.length) index = pendingBlank[0].index - 1;
              break;
            }
            if (!part.trim()) {
              pendingBlank.push({ part, index: index + 1 });
              index++;
              continue;
            }
            if (/^[ \t]*/.exec(part)[0].length <= prefix.length - quote.length) {
              if (pendingBlank.length) index = pendingBlank[0].index - 1;
              break;
            }
            if (pendingBlank.length) {
              for (const blank of pendingBlank) parts.push(blank.part);
              pendingBlank.length = 0;
            }
            index++; parts.push(part); end = next.index + next[1].length;
          }
          if (pendingBlank.length) index = pendingBlank[0].index - 1;
          const scalar = parts.join("\n");
          const withheld = sequence && markedSequenceSummary(scalar, fieldKey);
          const anchor = leadingProps.anchor;
          if (anchor) {
            anchors.set(anchor.slice(1), {
              value: scalar,
              start: start + leadingProps.prefixLength,
              end,
              withheld: !!withheld,
            });
          }
          if (withheld) replacement = (anchor ? anchor + " " : "") + JSON.stringify(withheld);
        } else replacement = withholdYamlSequenceValue(value, sequence, start, fieldKey);
        while (index + 1 < lines.length && lines[index + 1].index < end) index++;
        if (replacement != null && replacement !== value) {
          if (redactions && !sequence && hiddenSequenceLabelEnds(line[1]).length) redactions.push("possible sequence after a label");
          replace(start, end, replacement);
        }
      }
    }
    const ordered = [...replacements.entries()]
      .map(([start, entry]) => ({ start, end: entry.end, text: entry.text }))
      .sort((a, b) => a.start - b.start || b.end - a.end);
    const disjoint = [];
    let lastEnd = -1;
    for (const entry of ordered) {
      if (entry.start < lastEnd) continue;
      disjoint.push(entry);
      lastEnd = entry.end;
    }
    for (const entry of disjoint.reverse()) {
      text = text.slice(0, entry.start) + entry.text + text.slice(entry.end);
    }
    return text;
  }

  // Handle the report's explicitly marked copies before treating the body as YAML.
  text = withholdYamlSequences(withholdSequenceFences(text, redactions));
  // Unlabelled DNA in prose or FASTA, including wrapped lines.
  // Keep the scanner's offsets while excluding header letters from residues.
  const scan = text.replace(/^(?:[ \t]*(?:>[ \t]?|[-+*][ \t]+))*[ \t]*(ORIGIN\b[^\r\n]*)$|^>[^\s\r\n][^\r\n]*$/gim, (line, origin) =>
    !origin && line.startsWith(">") && (line.includes(":") || /^[>\s\dACGTURYSWKMBDHVN]+$/i.test(line) || /[ACGTURYSWKMBDHVN]{20,}/i.test(line))
      ? line : " ".repeat(line.length));
  const ranges = [...biologicalSequenceRuns(scan, undefined, 20, false)].filter(run => run.offsets.length);
  for (const run of ranges.sort((a, b) => b.offsets[0] - a.offsets[0])) {
    const start = run.offsets[0], end = run.offsets[run.offsets.length - 1] + 1;
    text = text.slice(0, start) + sequenceSummary(run.value) + text.slice(end);
  }
  // Last, so that it can only withhold more of what the readers above leave.
  const withheld = withholdHiddenLabelSequences(text);
  if (withheld !== text) redactions?.push("possible sequence after a label");
  return withheld;
}

export function sanitizeGBrainKnowledgeBody(body, privacy, includeSequences = true) {
  const archiveProjection = projectGenBankArchives(typeof body === "string" ? body : "");
  let text = stripMarkdownComments(archiveProjection.text);
  const redactions = archiveProjection.needsReview ? ["Original GenBank archive needs review"] : [];
  text = redactCredentialUrls(text, () => redactions.push("URL credentials"));
  if (/`{3,}|~{3,}/.test(text)) for (const range of fencedCodeRanges(text).reverse()) {
    const json = /(?:^|[-_.])json\b/i.test(fenceLanguage(range.info));
    if (!json && !/(?:^|\n)---\r?\n[\s\S]*?\bmolbio[-_]kind\s*:/i.test(range.unwrapped)) continue;
    redactions.push(json ? "JSON provenance block" : "embedded note source block");
    const label = json ? "JSON provenance block" : "Embedded note source";
    const newline = text.slice(range.start, range.end).match(/(?:\r\n?|\n)$/)?.[0] ?? "";
    text = text.slice(0, range.start) + "> [" + label + " omitted from the shared-memory projection.]" + newline + text.slice(range.end);
  }
  if (!includeSequences) text = withholdSequences(text, redactions);
  text = text.replace(SECRET_LINE, () => {
    redactions.push("credential-like line");
    return "> [Credential-like line omitted from the shared-memory projection.]";
  });
  const scrubbed = scrubPrivateText(text, privacy);
  if (scrubbed !== text) redactions.push("private reference");
  text = scrubbed;
  return { body: text.trim(), redactions: unique(redactions) };
}

export function buildGBrainSetupPlan(input) {
  const sourceId = clean(input?.sourceId) || "molbio-team";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(sourceId)) {
    throw new Error("sourceId must be 1-32 lowercase alphanumeric characters with optional interior hyphens");
  }
  const projectionPath = clean(input?.projectionPath);
  if (!projectionPath) throw new Error("projectionPath is required");
  const packName = clean(input?.packName) || MOLBIO_GBRAIN_PACK_NAME;
  if (packName !== MOLBIO_GBRAIN_PACK_NAME) throw new Error("The guarded native setup uses the checked-in MolBio schema pack; review a separate adapter before selecting another pack.");
  const displayName = clean(input?.displayName) || "MolBio Team Knowledge";
  const federated = input?.federated !== false;
  // An absolute helper path makes every command runnable as pasted from any folder.
  const helper = ["node", clean(input?.helperPath) || "addons/gbrain/bin/molbio-gbrain.mjs"];
  const connection = clean(input?.connectionPath) || "<reviewed-local-connection.json>";
  const native = (command, apply = false) => [...helper, command, "--connection", connection, "--output", projectionPath, ...(apply ? ["--apply"] : [])];
  const commands = [
    { id: "validate-pack", mutates: false, mayUseProviders: false, argv: [...helper, "native-status", "--connection", connection] },
    {
      id: "register-source",
      mutates: true,
      mayUseProviders: false,
      argv: native("native-connect", true),
    },
    { id: "bind-schema", mutates: false, mayUseProviders: false, argv: [...helper, "native-status", "--connection", connection] },
    { id: "preview-sync", mutates: false, mayUseProviders: false, argv: native("native-sync") },
    { id: "sync", mutates: true, mayUseProviders: false, argv: native("native-sync", true) },
    { id: "verify", mutates: false, mayUseProviders: false, argv: native("native-verify") },
  ];
  const words = clean(input?.exampleQuery).match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
  if (words?.length) {
    const query = words.slice(0, 6).join(" ");
    commands.push({ id: "query", mutates: false, mayUseProviders: false,
      argv: [...helper, "native-query", "--connection", connection, "--query", query] });
  }
  return {
    schemaVersion: MOLBIO_GBRAIN_SCHEMA_VERSION,
    sourceId,
    projectionPath,
    packName,
    mode: "native-keyword",
    connectionPath: connection,
    suggestedSnapshotPath: `${projectionPath}-ingest`,
    displayName,
    requestedFederated: federated,
    federatedOnConnect: false,
    commands: commands.map((command) => ({ ...command, shell: command.argv.map(shellQuote).join(" ") })),
    notes: [
      "Review a local connection file naming the dedicated keyless runtime, separate committed snapshot, external ingestion ledger, and private allowed/denied OAuth credential files. Native connect registers an empty source and validates/binds the checked-in MolBio pack.",
      "Provision independent source-scoped readers before syncing. Approve the exact generation, profile, visibility, privacy review, and removal paths. The native helper checks access before publication and enforces no embeddings, model calls, extraction, or Git pull/push.",
      "Native sync records actual indexed Git watermarks and current native page hashes/revisions, then verifies citations, denied access, and searchable deletion. A local projection receipt alone is insufficient.",
      "For separate team access scopes use separate authenticated sources. Folder conventions alone are not an authorization boundary; local shared files/database credentials remain a different trust boundary.",
    ],
  };
}

/** Only link-bearing fields need Obsidian lookup; never scan sequence/evidence payloads. */
export function gbrainRelationReferences(frontmatter) {
  return unique([
    ...RELATION_FIELDS.flatMap(relation => relation.keys.flatMap(key => stringList(frontmatter[key]))),
    ...stringList(frontmatter.source),
    ...(Array.isArray(frontmatter.links) ? frontmatter.links : [])
      .filter(link => link && typeof link === "object" && link.target)
      .map(link => String(link.target)),
  ]);
}

// Once YAML has been decoded an alias is indistinguishable from a second
// copy. Index marked scalar values before projecting *any* metadata, including
// labels and mapping keys that may precede the sequence field in the note.
function sequenceProperties(frontmatter, includeSequences) {
  const fields = [], withheld = new Set(), seen = new Map();
  const visit = (value, path, role) => {
    if (typeof value === "string" && value.trim() && role !== "metadata") {
      if (role === "restricted" || !includeSequences) withheld.add(value.trim());
      if (role === "sequence") fields.push([path, value]);
      return;
    }
    if (!value || typeof value !== "object") return;
    const roles = seen.get(value) ?? new Set();
    if (roles.has(role)) return;
    roles.add(role);
    seen.set(value, roles);
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      // Keys inside a marked collection can themselves be payload, not field names.
      const label = role !== "metadata" ? path : path ? path + "." + key : key;
      const marked = isRawSequenceField(key);
      const next = role === "restricted" || marked && /(?:trace|reads?|genbank|fastq)/i.test(key)
        ? "restricted" : marked ? "sequence" : role;
      visit(entry, label, next);
    }
  };
  visit(frontmatter, "", "metadata");
  const isWithheld = value => withheld.size > 0 && (withheld.has(value.trim())
    || value.split(/[^\p{L}\p{N}_*-]+/u).some(token => token.length >= 6 && withheld.has(token)));
  const label = value => {
    if (isWithheld(value)) return "[Sequence withheld]";
    if (includeSequences || value.length < 20 && !/[:\n\r]/.test(value)) return value;
    return withholdSequences(value);
  };
  return { fields, isWithheld, label, includeSequences };
}

function projectRecord(record, context) {
  const omittedFields = [];
  const redactions = [];
  const metadata = {};
  const sequences = record.sequences.includeSequences === context.includeSequences
    ? record.sequences : sequenceProperties(record.frontmatter, context.includeSequences);
  const title = sequences.label(record.title), kind = sequences.label(record.kind || "note");
  const projectValue = (value, key) => sanitizeMetadataValue(value, redactions, context.privacy, key, context.includeSequences, sequences);
  const hasDirectMetadata = Object.keys(record.frontmatter).some(key => /^molbio[-_]verification[-_]/i.test(key));
  const rawDirectStatus = record.frontmatter["molbio-verification-status"];
  const directStatus = typeof rawDirectStatus === "string" ? rawDirectStatus.trim().toLowerCase() : null;
  const recognizedDirectStatus = ["verified", "warning", "unverified"].includes(directStatus) ? directStatus : null;
  const savedReview = recognizedDirectStatus === "verified" || recognizedDirectStatus === "warning";
  const earlierPolicy = record.frontmatter["molbio-verification-evidence-version"] !== DIRECT_SANGER_VERIFICATION_EVIDENCE_VERSION;
  // A projection has no live trace/reference check. Keep the saved claim separately
  // so a team reader can distinguish review history from verified current evidence.
  const projectedStatus = savedReview
    ? (earlierPolicy && recognizedDirectStatus === "verified" ? "warning" : "unverified")
    : recognizedDirectStatus ?? (hasDirectMetadata ? "unverified" : null);
  if (hasDirectMetadata && !recognizedDirectStatus) {
    metadata.molbio_verification_status = "unverified";
    metadata.molbio_verification_standing = "evidence-unchecked";
  }
  for (const key of COORDINATION_FIELDS) {
    if (!(key in record.frontmatter)) continue;
    // Any canonical direct verdict wins over a conflicting descriptive alias.
    if (key === "verification-status" && hasDirectMetadata) continue;
    if (SECRET_KEY.test(key) || isRawSequenceField(key)) {
      omittedFields.push(key);
      continue;
    }
    const sourceValue = key === "molbio-verification-status"
      ? projectedStatus ?? record.frontmatter[key]
      : key === "molbio-verification-evidence-version"
        ? Number.isSafeInteger(record.frontmatter[key]) && record.frontmatter[key] > 0
          ? record.frontmatter[key]
          : undefined
        : record.frontmatter[key];
    const value = projectValue(sourceValue, key);
    if (value !== undefined && value !== "") {
      metadata[toSnakeCase(key)] = value;
      if (key === "molbio-verification-status" && savedReview) {
        const saved = projectValue(recognizedDirectStatus, key);
        if (saved !== undefined && saved !== "") {
          metadata.molbio_saved_verification_status = saved;
          metadata.molbio_verification_standing = earlierPolicy ? "reviewed-earlier" : "evidence-unchecked";
        }
      }
    }
  }
  const location = record.frontmatter.location;
  if (location && typeof location === "object" && !Array.isArray(location)) {
    for (const key of ["freezer", "shelf", "box", "well"]) {
      const value = projectValue(location[key], key);
      if (value !== undefined && value !== "") metadata[key] = value;
    }
  }
  for (const key of Object.keys(record.frontmatter)) {
    if (SECRET_KEY.test(key) || isRawSequenceField(key)) omittedFields.push(key);
  }

  const relations = {};
  for (const relation of RELATION_FIELDS) {
    const refs = relation.keys.flatMap((key) => stringList(record.frontmatter[key]).map((ref) => ({ key, ref })));
    if (relation.output === "inputs" && typeof record.frontmatter.source === "string"
      && context.resolver(record.frontmatter.source, record.sourcePath)) refs.push({ key: "source", ref: record.frontmatter.source });
    const resolved = [];
    const textValues = new Map();
    for (const { key, ref } of refs) {
      if (sequences.label(ref) !== ref) continue;
      if (isPrivateReference(ref, context.privacy) || isPrivateReference(record.resolvedReferences?.[ref], context.privacy)) {
        redactions.push("private relation");
        continue;
      }
      const slug = context.resolver(ref, record.sourcePath);
      if (slug) {
        resolved.push(slug);
        if (context.resolver.isNotePath(ref, record.sourcePath)) {
          context.warnings.push(plainPathWarning(record.sourcePath, key, ref, record.aliasedValues?.[key]?.includes(ref), NOTE_REFERENCE_FIELDS.has(key)));
        }
      }
      else if (TEXT_OR_LINK_FIELDS.has(key) && !/^\[\[[\s\S]*\]\]$/.test(ref)) {
        const value = projectValue(ref, key);
        if (value) textValues.set(key, [...(textValues.get(key) ?? []), value]);
      }
      else if (relation.output !== "artifacts" || isMissingArtifactReference(ref, record.sourcePath, context.vaultFiles)) {
        context.warnings.push(`${record.sourcePath}: unresolved ${relation.output} reference ${JSON.stringify(ref)}.`);
      }
    }
    for (const [key, values] of textValues) {
      metadata[toSnakeCase(key)] = Array.isArray(record.frontmatter[key]) ? values : values.join(", ");
    }
    if (resolved.length > 0) relations[relation.output] = unique(resolved).sort();
  }
  for (const [index, link] of (Array.isArray(record.frontmatter.links) ? record.frontmatter.links : []).entries()) {
    if (!link || typeof link !== "object" || !link.target) continue;
    if (sequences.label(String(link.target)) !== String(link.target)) continue;
    if (isPrivateReference(String(link.target), context.privacy) || isPrivateReference(record.resolvedReferences?.[String(link.target)], context.privacy)) {
      redactions.push("private relation");
      continue;
    }
    const slug = context.resolver(String(link.target), record.sourcePath);
    if (!slug) {
      context.warnings.push(`${record.sourcePath}: unresolved links[${index}].target reference ${JSON.stringify(String(link.target))}.`);
      continue;
    }
    const relation = toSnakeCase(String(link.relation || "related"));
    const field = relation === "derived_from" ? "derived_from"
      : ["native_result", "expected_report"].includes(relation) ? "results"
      : relation === "citation" ? "articles"
      : relation === "private_review" ? "reviews"
      : ["project", "experiment", "protocol", "result", "material", "sample", "dataset", "article", "artifact"].includes(relation)
        ? `${relation}s` : "related";
    if (context.resolver.isNotePath(String(link.target), record.sourcePath)) {
      context.warnings.push(plainPathWarning(record.sourcePath, field, String(link.target), record.aliasedValues?.links?.includes(String(link.target).trim())));
    }
    relations[field] = unique([...(relations[field] ?? []), slug]).sort();
  }

  const artifacts = [];
  for (const artifact of structuredArtifacts(record.frontmatter)) {
    const target = artifact.path || artifact.url || artifact.href || artifact.filename;
    if (isResearchFrontmatterPrivate(artifact) || (target && isPrivateReference(target, context.privacy))) {
      redactions.push("private artifact");
      continue;
    }
    // Explicit allowlist: scan evidence and arbitrary metadata are not a sharing contract.
    const projected = {};
    for (const key of ["id", "kind", "type", "path", "url", "href", "filename", "name", "label", "mimeType", "sensitivity", "private"]) {
      const value = projectValue(artifact[key], key);
      if (value !== undefined) projected[key] = value;
    }
    artifacts.push(projected);
    const slug = target && context.resolver(target, record.sourcePath);
    if (slug) relations.artifacts = unique([...(relations.artifacts ?? []), slug]).sort();
  }
  artifacts.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const id = readMolBioId(record.frontmatter)
    || record.slug;
  // The app augments parsed frontmatter with hidden cloning metadata; the CLI
  // does not. Hash the captured source frontmatter for identical page bytes,
  // stripping any leading UTF-8 BOM because Obsidian strips it on read.
  const rawFrontmatter = record.sourceText?.match(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)?.[0]?.replace(/^\uFEFF/, "");
  const sourceHash = typeof record.sourceText === "string"
    ? stableTextHash(withholdSequences(scrubPrivateText(rawFrontmatter ?? "", context.privacy).replace(SECRET_LINE, "[credential withheld]")))
    : sequences.label(firstString(record.frontmatter, ["source-hash", "sourceHash", "sequence-hash"]))
      || stableTextHash(JSON.stringify(safeFingerprintValue(record.frontmatter, context.privacy)));
  const frontmatter = {
    title,
    type: record.pageType,
    molbio_id: id,
    molbio_kind: kind,
    source_path: record.sourcePath,
    source_hash: sourceHash,
    projection_schema: MOLBIO_GBRAIN_SCHEMA_VERSION,
    projection_profile: context.profile,
    visibility: context.visibility,
    ...metadata,
    ...relations,
    ...(artifacts.length ? { artifact_records: artifacts } : {}),
  };

  const lines = [
    "---",
    ...Object.keys(frontmatter).sort().map((key) => `${key}: ${JSON.stringify(frontmatter[key])}`),
    "---",
    "",
    `# ${title}`,
    "",
    `> Derived from \`${record.sourcePath}\`. The MolBio vault remains the source of truth.`,
  ];
  const metadataEntries = Object.entries(metadata);
  if (metadataEntries.length > 0) {
    lines.push("", "## Team metadata", "", ...metadataEntries.map(([key, value]) => `- **${humanize(key)}:** ${formatMarkdownValue(value)}`));
  }
  const relationEntries = Object.entries(relations);
  if (relationEntries.length > 0) {
    lines.push("", "## Relationships", "");
    for (const [key, slugs] of relationEntries) {
      const label = RELATION_FIELDS.find((entry) => entry.output === key)?.label ?? humanize(key);
      lines.push(`- **${label}:** ${slugs.map((slug) => `[[${slug}]]`).join(", ")}`);
    }
  }
  if (context.profile === "knowledge") {
    const archiveProjection = projectGenBankArchives(record.body);
    const sanitized = sanitizeGBrainKnowledgeBody(remapBodyLinks(archiveProjection.text, record.sourcePath, context), context.privacy, context.includeSequences);
    if (sequences.fields.length) lines.push("", "## Sequence properties", "", ...sequences.fields.map(([key, value]) => {
      const label = key.split(".").map(sequences.label).join(".");
      const displayed = context.includeSequences && !sequences.isWithheld(value)
        ? value : markedSequenceSummary(value, key) ?? "[Sequence withheld]";
      return `- **${label}:** ${displayed}`;
    }));
    if (archiveProjection.needsReview) redactions.push("Original GenBank archive needs review");
    redactions.push(...sanitized.redactions);
    if (sanitized.body) lines.push("", "## Shared note", "", sanitized.body);
  }
  const markdown = `${lines.join("\n").trim()}\n`;
  return {
    sourcePath: record.sourcePath,
    relativePath: record.relativePath,
    slug: record.slug,
    pageType: record.pageType,
    kind,
    title,
    markdown,
    contentHash: stableTextHash(markdown),
    omittedFields: unique(omittedFields.map(sequences.label)).sort(),
    redactions: unique(redactions),
  };
}

function isInventoryHistory(record) {
  if (["inventory-transaction", "inventory-operation"].includes(record.kind)) return true;
  // Match the inventory writer's portable namespace rules (case, slashes,
  // Unicode NFC, and Windows trailing-dot/space aliases).
  const path = record.sourcePath.replace(/\\/g, "/").normalize("NFC").toLowerCase()
    .split("/").filter((part) => part && part !== ".")
    .map((part) => part.replace(/[ .]+$/g, "")).join("/");
  return ["inventory/transactions", "inventory/operations", "_molbio/inventory-operations", "inventory/.recovery"]
    .some((folder) => path === folder || path.startsWith(`${folder}/`));
}

function publicSequenceSource(record) {
  return { path: record.sourcePath, content: record.sourceText ?? `${JSON.stringify(record.frontmatter)}\n${record.body}` };
}

function normalizeRecord(value) {
  const input = value && typeof value === "object" ? value : {};
  const sourcePath = normalizeVaultPath(input.sourcePath ?? input.path ?? "");
  const frontmatter = input.frontmatter && typeof input.frontmatter === "object" && !Array.isArray(input.frontmatter)
    ? withoutLoops(input.frontmatter)
    : {};
  const declaredKind = firstString(frontmatter, ["molbio-kind", "molbio_kind"]);
  const researchKind = firstString(frontmatter, ["molbio-research-kind", "molbio_research_kind"]);
  const hintedKind = FOLDER_KIND_HINTS.find(([pattern]) => pattern.test(sourcePath))?.[1];
  const kind = clean((declaredKind && declaredKind.toLowerCase() !== "other" ? declaredKind : "") || researchKind || firstString(frontmatter, ["type"]) || (declaredKind || hintedKind)).toLowerCase();
  const title = firstString(frontmatter, ["title", "name", "displayName"])
    || basenameWithoutExtension(sourcePath)
    || "Untitled MolBio record";
  return { sourcePath, frontmatter, resolvedReferences: input.resolvedReferences, aliasedValues: input.aliasedValues, body: typeof input.body === "string" ? input.body : "", publicSequenceWhitelist: input.publicSequenceWhitelist, sourceText: typeof input.sourceText === "string" ? input.sourceText : undefined, unreadableFrontmatter: input.unreadableFrontmatter === true, kind, title, managedExport: input.managedExport === true };
}

/** Whether a list or a mapping holds itself, directly or further down. */
function holdsLoop(value, state = new Map()) {
  if (state.has(value)) return state.get(value) === "open";
  state.set(value, "open");
  for (const held of Object.values(value)) if (held && typeof held === "object" && holdsLoop(held, state)) return true;
  state.set(value, "read");
  return false;
}

const LOOPED_FRONTMATTER_ENTRIES = 100_000;

/** A YAML alias can make a list or a mapping hold itself, and everything that
 * walks or prints such front matter would never end. Returns front matter
 * without a loop as it is, or else a copy with a label wherever an entry meets
 * itself among its own parents. An entry that is only reused is copied in full
 * each time, so no property depends on the ones before it. A loop in a property
 * that decides privacy (a privacy field, tags, artifacts), or a copy that grows
 * past the limit, makes the note private. Entries are copied level by level, so
 * the limit cuts off the deepest ones and not a privacy flag near the top. */
function withoutLoops(frontmatter) {
  if (!frontmatter || typeof frontmatter !== "object" || !holdsLoop(frontmatter)) return frontmatter;
  const steps = [];
  let closed = false;
  const place = (held, parent, field) => {
    if (!held || typeof held !== "object") return held;
    let above = parent;
    while (above && above.entry !== held) above = above.parent;
    if (above || steps.length >= LOOPED_FRONTMATTER_ENTRIES) {
      const key = normalizeResearchFrontmatterKey(field);
      closed ||= !above || RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(key) || ["tags", "tag", "artifacts"].includes(key);
      return "[refers to itself]";
    }
    const copy = Array.isArray(held) ? [] : {};
    steps.push({ entry: held, copy, parent, field });
    return copy;
  };
  const copy = place(frontmatter);
  for (const step of steps) for (const [key, held] of Object.entries(step.entry)) {
    const value = place(held, step, step.field ?? key);
    Object.defineProperty(step.copy, key, { value, enumerable: true, writable: true, configurable: true });
  }
  if (closed) copy["molbio-private"] = true;
  return copy;
}

function routeForKind(kind) {
  return ROUTES.get(kind) ?? ["molbio/notes", "molbio-note"];
}

function buildResolver(records) {
  const bindings = new Map(records.map(record => [record.sourcePath, record.resolvedReferences ?? {}]));
  const exact = new Map(records.map((record) => [normalizeReference(record.sourcePath), record.slug]));
  const aliases = new Map();
  const ambiguous = new Set();
  const resolved = new Map();
  for (const record of records) {
    const values = [
      record.sourcePath,
      record.sourcePath.replace(/\.md$/i, ""),
      basenameWithoutExtension(record.sourcePath),
      readMolBioId(record.frontmatter),
    ].filter(Boolean);
    for (const value of values) {
      const key = normalizeReference(value);
      if (!key) continue;
      const prior = aliases.get(key);
      if (prior && prior !== record.slug) ambiguous.add(key);
      else aliases.set(key, record.slug);
    }
  }
  const noteAliases = new Set(records.map(record => normalizeReference(basenameWithoutExtension(record.sourcePath))));
  const ids = new Set(records.map(record => normalizeReference(readMolBioId(record.frontmatter))).filter(Boolean));
  const resolver = (reference, sourcePath = "") => {
    const cacheKey = `${sourcePath}\n${reference}`;
    if (resolved.has(cacheKey)) return resolved.get(cacheKey);
    const sourceBindings = bindings.get(sourcePath);
    const bound = sourceBindings && Object.prototype.hasOwnProperty.call(sourceBindings, reference)
      && typeof sourceBindings[reference] === "string" ? sourceBindings[reference] : "";
    const key = normalizeReference(bound || reference);
    const linkpath = clean(reference).replace(/^\[\[/, "").replace(/\]\]$/, "").split(/[|#]/, 1)[0];
    const relative = normalizeReference(resolveRelativeReference(linkpath, sourcePath));
    // Explicit relative links must never be redirected to a root path or alias.
    const explicitRelative = !bound && /^(?:\.\.?\/)/.test(linkpath.replace(/^<|>$/g, ""));
    const slug = bound ? exact.get(key) || (key && !ambiguous.has(key) ? aliases.get(key) : undefined)
      : explicitRelative ? exact.get(relative)
      : exact.get(key) || exact.get(relative) || (key && !ambiguous.has(key) ? aliases.get(key) : undefined);
    resolved.set(cacheKey, slug);
    return slug;
  };
  resolver.isNotePath = (reference, sourcePath) => {
    if (reference.trim().startsWith("[[") || /^[a-z][a-z\d+.-]*:/i.test(reference)) return false;
    // A bare name such as "pUC19" is a label, not a path a move would break.
    if (!/\/|\.[A-Za-z0-9]+$/.test(reference.trim())) return false;
    const key = normalizeReference(reference);
    if (ids.has(key)) return false;
    return exact.has(key) || exact.has(normalizeReference(resolveRelativeReference(reference, sourcePath))) || noteAliases.has(key);
  };
  return resolver;
}

function vaultFileIndex(paths) {
  const full = new Set();
  const names = new Set();
  for (const path of paths) {
    const key = normalizeReference(path);
    full.add(key);
    names.add(key.split("/").pop());
  }
  return { full, names };
}

/**
 * An `artifacts` value that no note resolves is either a missing note or a file
 * that is not a note. A file that exists is no warning. When the vault's files
 * are unknown, a file path is not guessed to be missing.
 */
function isMissingArtifactReference(reference, sourcePath, vaultFiles) {
  const linkpath = clean(reference).replace(/^\[\[/, "").replace(/\]\]$/, "").split(/[|#]/, 1)[0].trim();
  if (/^[a-z][a-z\d+.-]*:/i.test(linkpath) || /\.md$/i.test(linkpath) || !/\.[A-Za-z0-9]+$/.test(linkpath)) return true;
  if (!vaultFiles) return false;
  const key = normalizeReference(linkpath);
  return !(vaultFiles.full.has(key)
    || vaultFiles.full.has(normalizeReference(resolveRelativeReference(linkpath, sourcePath)))
    || (!linkpath.includes("/") && vaultFiles.names.has(key)));
}

function plainPathWarning(sourcePath, field, reference, aliased = false, migrated = true) {
  // The migration skips a value under a YAML anchor or alias, and every key
  // outside NOTE_REFERENCE_FIELDS, so it cannot keep those.
  const advice = aliased ? NOTE_REFERENCE_ADVICE.aliased
    : migrated ? NOTE_REFERENCE_ADVICE.migrate
    : NOTE_REFERENCE_ADVICE.skippedKey;
  return `${sourcePath}: Plain path in ${field}: ${reference}. ${advice}`;
}

function structuredArtifacts(frontmatter) {
  return (Array.isArray(frontmatter.artifacts) ? frontmatter.artifacts : [])
    .filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
}

function resolveRelativeReference(reference, sourcePath) {
  const parts = sourcePath.split("/").slice(0, -1);
  for (const part of reference.replace(/^<|>$/g, "").split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function remapBodyLinks(body, sourcePath, context) {
  const remap = (target, label, original) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return original;
    if (isPrivateReference(target, context.privacy)
      || isPrivateReference(resolveRelativeReference(target, sourcePath), context.privacy)) return "[private reference omitted]";
    const slug = context.resolver(target, sourcePath);
    if (!slug) return label; // Excluded and unresolved notes must not become dangling projected links.
    const anchor = target.match(/#[^?]*$/)?.[0] ?? "";
    return `[[${slug}${anchor}|${label}]]`;
  };
  const rewrite = text => text
    .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (original, target, label) => original.startsWith("!") ? ""
      : remap(target, label || markdownWikilinkLabel(target), original))
    .replace(/!?\[([^\[\]]*)\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)/g, (original, label, target) => remap(target.replace(/^<|>$/g, ""), label, original));
  // Diagram brackets are grammar (Mermaid's [[label]] is a node shape).
  // Rewriting them as wikilinks can erase the shape and hide its label from
  // the final privacy check. Preserve the shared reader's diagram labels.
  const diagrams = /`{3}|~{3}/u.test(body)
    ? markdownPlainText(body, { mapped: false }).blocks.filter(block => block.kind === "diagram") : [];
  if (!diagrams.length) return rewrite(body);
  const chunks = []; let cursor = 0;
  for (const { start, end } of diagrams) {
    chunks.push(rewrite(body.slice(cursor, start)), body.slice(start, end)); cursor = end;
  }
  chunks.push(rewrite(body.slice(cursor)));
  return chunks.join("");
}

function sanitizeMetadataValue(value, redactions, privacy, key, includeSequences, sequences) {
  if (value == null) return undefined;
  if (typeof value === "string") {
    if (sequences.isWithheld(value)) return "[Sequence withheld]";
    if (/(?:path|url|href|link|source|parent|sample|operation|artifact|note|molbio[-_]id)/i.test(key)
      && isPrivateReference(value, privacy)) {
      redactions.push("private reference");
      return "[private reference omitted]";
    }
    const sanitized = sanitizeGBrainKnowledgeBody(value, privacy, includeSequences);
    redactions.push(...sanitized.redactions);
    return sanitized.body;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((entry) => sanitizeMetadataValue(entry, redactions, privacy, key, includeSequences, sequences)).filter((entry) => entry !== undefined);
  if (typeof value === "object") {
    const out = {};
    for (const [key, nested] of Object.entries(value)) {
      if (SECRET_KEY.test(key) || isRawSequenceField(key) || sequences.label(key) !== key) continue;
      const cleanValue = sanitizeMetadataValue(nested, redactions, privacy, key, includeSequences, sequences);
      if (cleanValue !== undefined) out[key] = cleanValue;
    }
    return out;
  }
  return undefined;
}

function safeFingerprintValue(value, privacy) {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return sanitizeGBrainKnowledgeBody(value, privacy).body;
  if (Array.isArray(value)) return value.map((entry) => safeFingerprintValue(entry, privacy));
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (SECRET_KEY.test(key) || isRawSequenceField(key)) continue;
      out[key] = safeFingerprintValue(value[key], privacy);
    }
    return out;
  }
  return undefined;
}

function normalizeReference(value) {
  let text = clean(value);
  const wiki = text.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]$/);
  if (wiki) text = wiki[1];
  text = text.replace(/^<|>$/g, "").split(/[?#]/, 1)[0].replace(/^\.\//, "");
  try { text = decodeURIComponent(text); } catch { /* Keep an invalid encoded path literal. */ }
  return normalizeVaultPath(text).replace(/\.md$/i, "").toLowerCase();
}

// Mirrors the vault-normalized ledger scope in src/agent-write-ledger.ts;
// this standalone Node module cannot import the plugin's TypeScript runtime.
function isAgentLedgerPath(path) {
  const key = normalizeVaultPath(path).replace(/\u00A0|\u202F/g, " ").normalize("NFC").split("/")
    .filter(part => part !== ".").map(part => part.replace(/[. ]+$/, "")).join("/").trim().toLowerCase();
  return key === "molbio/agent ledger.md" || key.startsWith("molbio/agent ledger.md/")
    || key === "molbio/agent ledger" || key.startsWith("molbio/agent ledger/");
}

// The standalone CLI cannot import the portable path rules in src/notebook-export-root.ts.
export function isManagedExportPath(path) {
  if (typeof path !== "string") return false;
  const raw = path.trim().replace(/\\/g, "/");
  return hasManagedExportRoot(raw) || (raw.includes("%") && hasManagedExportRoot(decodeCredentialUrlText(raw)));
}

function hasManagedExportRoot(path) {
  const segments = [];
  for (const raw of path.split("/")) {
    const trimmed = raw.trim();
    if (trimmed === "..") {
      segments.pop();
      continue;
    }
    const segment = trimmed.replace(/[. ]+$/g, "");
    if (segment) segments.push(segment);
  }
  const [first, second] = segments.slice(0, 2).map(segment => segment.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._~-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase());
  return first === "molbio-exports" || first === "molbio" && second === "exports";
}

function* buildPrivateReferencePolicySteps(records, publicRecords, progress) {
  const exact = new Set();
  const names = [];
  const privateLines = new Set();
  const privateRuns = new Set();
  const referenceLinks = new Set();
  const proseNames = new Set();
  const archiveDna = new Set();
  const archiveProtein = new Set();
  const archiveSpans = new Set();
  const supplied = records.find(record => record.publicSequenceWhitelist)?.publicSequenceWhitelist;
  // A private link label that names a public note is that note's name, which
  // its own page shows. Any other label is evidence.
  const publicNotePaths = new Set(publicRecords.flatMap(record => [normalizeReference(record.sourcePath), normalizeReference(basenameWithoutExtension(record.sourcePath))]));
  const publicRoots = new Set(publicRecords.map(record => normalizeReference(record.sourcePath)).filter(path => !path.includes("/")));
  const isPublicNote = (destination) => !/^(?:\[\[)?[a-z][a-z0-9+.-]*:/iu.test(destination)
    && (publicNotePaths.has(normalizeReference(destination)) || publicNotePaths.has(normalizeReference(destination).split("/").pop()));
  for (const record of records) {
    const base = basenameWithoutExtension(record.sourcePath);
    registerPrivateReference(record, { exact, publicRoots });
    // Ledger files remain excluded link destinations without contributing evidence.
    if (isAgentLedgerPath(record.sourcePath)) { yield progress(); continue; }
    const identities = [base, record.title, ...identityIds(record.frontmatter), ...stringList(record.frontmatter.aliases), ...stringList(record.frontmatter.alias)];
    for (const identity of identities) {
      if (identity.length >= 4 && !GENERIC_PRIVATE_NAMES.has(identity.toLowerCase())
        && !/^[ACDEFGHIKLMNPQRSTVWY]{40,}$/.test(identity)) {
        names.push({ identity: identity.toLowerCase(), note: base,
          pattern: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(identity)}(?![\\p{L}\\p{N}_])`, "iu") });
        proseNames.add(identity);
      }
    }
    // Stored hashes are source identifiers even when copied into unrelated
    // fields or mapping keys. Keep the established organism/reagent rules.
    const hashValues = [];
    JSON.stringify(record.frontmatter, (key, value) => {
      if (/(?:hash|checksum|fingerprint)/iu.test(key) && value != null) {
        hashValues.push(typeof value === "string" ? value : JSON.stringify(value));
      }
      return value;
    });
    for (const identifier of distinctivePrivateIdentifiers(hashValues.join("\n"))) {
      const term = normalizePrivateProse(identifier);
      if (!PUBLIC_SOURCE_IDENTIFIERS.has(term)) privateLines.add(term);
    }
    for (const identifier of distinctivePrivateIdentifiers(record.body, record.frontmatter, true)) privateLines.add(normalizePrivateProse(identifier));
    const proseBody = supplied ? publicReferenceProseSource(record.body, supplied) : record.body;
    const proseFrontmatter = supplied ? publicReferenceProseValue(record.frontmatter, supplied) : record.frontmatter;
    const spans = [...privateProseSpans(proseBody, true, false, isPublicNote), ...privateFrontmatterProseSpans(proseFrontmatter)];
    for (const value of spans) for (const term of privateProseExactTerms(value)) {
      if (!PUBLIC_SOURCE_IDENTIFIERS.has(normalizePrivateProse(term))) privateLines.add(term);
    }
    for (const value of new Set([...spans, ...privateRunTexts(proseBody, isPublicNote), ...privateFrontmatterRunTexts(proseFrontmatter)])) addPrivateRuns(value, privateRuns);
    // Share also takes one-word headings; a page skip on "Primers" costs too much.
    for (const value of distinctivePrivateHeadings(record.body, 2)) privateLines.add(value);
    for (const pair of privateReferenceLinks(record.body)) referenceLinks.add(pair);
    const evidence = readGenBankArchiveEvidence(record.body);
    if (evidence.needsReview) throw new Error(privateGenBankArchiveReviewReason(record.sourcePath));
    // Share reads front matter with the body; a primer list there is private.
    const proteinNote = record.frontmatter["molbio-kind"] === "protein";
    for (const { kind, value } of privateSourceBiologicalSequenceRuns(record.sourceText ?? record.body, record.unreadableFrontmatter ? null : record.frontmatter, evidence, proteinNote)) {
      if (PUBLIC_SOURCE_IDENTIFIERS.has(normalizePrivateProse(value))) continue;
      const index = kind === "dna" ? archiveDna : archiveProtein;
      for (const kmer of biologicalSequenceKmers(value, kind)) index.add(kmer);
    }
    for (const span of evidence.spans) if (!PUBLIC_SOURCE_IDENTIFIERS.has(normalizePrivateProse(span))) archiveSpans.add(span.toLowerCase());
    yield progress();
  }
  if (!supplied) {
    // Like Share, one public quote is insufficient to declare private DNA public.
    // Only promote k-mers found in two independent public source notes.
    const publicCounts = new Map();
    const publicPaths = new Set();
    const shortDnaWidths = new Set(Array.from(archiveDna, kmer => kmer.length).filter(width => width < PRIVATE_DNA_WIDTH));
    for (const record of publicRecords) {
      if (archiveDna.size === 0 && archiveProtein.size === 0) { yield progress(); continue; }
      if (publicPaths.has(record.sourcePath)) continue;
      publicPaths.add(record.sourcePath);
      const seen = new Set();
      const text = `${JSON.stringify(record.frontmatter)}\n${projectGenBankArchives(record.body).text}`;
      for (const { kind, value } of biologicalSequenceRuns(text, undefined, PRIVATE_DNA_WIDTH, archiveProtein.size > 0, false)) {
        const index = kind === "dna" ? archiveDna : archiveProtein;
        for (const kmer of publicBiologicalSequenceWindows(value, kind, index, shortDnaWidths)) seen.add(kmer);
      }
      for (const kmer of seen) publicCounts.set(kmer, (publicCounts.get(kmer) ?? 0) + 1);
      yield progress();
    }
    for (const [kmer, count] of publicCounts) if (count >= 2) {
      archiveDna.delete(kmer);
      archiveProtein.delete(kmer);
      if (kmer.length === PRIVATE_DNA_WIDTH) for (const token of publicBiologicalSequenceKmers(kmer, "dna", shortDnaWidths)) archiveDna.delete(token);
    }
  } else {
    const privateKmers = privateSequenceKmersOutsideWhitelist(archiveDna, archiveProtein, supplied);
    archiveDna.clear(); archiveProtein.clear();
    for (const kmer of privateKmers.dnaKmers) archiveDna.add(kmer);
    for (const kmer of privateKmers.proteinKmers) archiveProtein.add(kmer);
  }
  const archiveSpanMatcher = yield* buildTextMatcherSteps(archiveSpans, progress);
  const privateLineMatcher = yield* buildTextMatcherSteps(privateLines, progress);
  const identities = [...proseNames].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const prosePattern = identities.length > 0
    ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${identities.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`, "giu")
    : null;
  const identityMatcher = yield* buildTextMatcherSteps(new Set(names.map(({ identity }) => publishedPrivacyText(identity, { mapped: false }).text).filter(Boolean)), progress);
  return { publicSequenceWhitelist: supplied, exact, publicRoots, names, identityMatcher, privateLineMatcher, privateRuns, referenceLinks, prosePattern, archiveDna, archiveProtein, archiveSpanMatcher };
}

function privateArchiveContentInText(text, privacy) {
  if (privacy.archiveSpanMatcher.find(text.toLowerCase(), () => true)) return true;
  for (const _match of privateSequenceMatches(text, privacy.archiveDna, privacy.archiveProtein, privacy.publicSequenceWhitelist)) return true;
  return false;
}

function registerPrivateReference(record, privacy) {
  for (const identity of [record.sourcePath, record.sourcePath.replace(/\.md$/i, ""),
    basenameWithoutExtension(record.sourcePath), ...identityIds(record.frontmatter),
    record.title, ...stringList(record.frontmatter.aliases), ...stringList(record.frontmatter.alias)]) {
    if (identity) {
      privacy.exact.add(normalizeReference(identity));
      // Record paths collapse URI slashes; retain the file identity too.
      for (const key of obsidianFileKeys(identity.replace(/^(<?obsidian:)\/(?=open\?|vault\/)/i, "$1//")) ?? []) {
        privacy.exact.add(key);
        privacy.publicRoots?.delete(key);
      }
    }
  }
  privacy.publicRoots?.delete(normalizeReference(record.sourcePath));
}

function privateIdentityInRecord(record, privacy) {
  const own = [record.sourcePath, record.title, ...identityIds(record.frontmatter)];
  // Most public identities contain no private name. The combined expression
  // rejects those in one pass; retain the ordered checks for the matching
  // cases so the reported private note remains exactly the same.
  if (!privacy.prosePattern || !own.some((value) => {
    privacy.prosePattern.lastIndex = 0;
    return privacy.prosePattern.test(value);
  })) return undefined;
  return privacy.names.find(({ pattern }) => own.some((value) => pattern.test(value)))?.note;
}

function identityIds(frontmatter) {
  return IDENTITY_FIELDS.map((key) => firstString(frontmatter, [key])).filter(Boolean);
}

function obsidianFileKeys(value, allReferences = false) {
  // Markdown reads &amp;, &#38; and &#x26; as "&", with leading zeros up to 7 decimal or 6 hex digits.
  // It reads every other complete character reference too, in one pass; a title after a link is not part of it.
  const text = allReferences ? clean(value).replace(/^<|>$/g, "").replace(MARKDOWN_REFERENCE, markdownReference).replace(/\s+"[^"]*"$/, "")
    : clean(value).replace(/^<|>$/g, "").replace(/&(?:amp|#0{0,5}38|#x0{0,4}26);/gi, "&");
  const uri = text.match(/^obsidian:\/\/open\?([^#]*)/i);
  // obsidian://vault/<vault>/<path> opens <path>, as file= does; a "+" in a path is literal.
  const vault = text.match(/^obsidian:\/\/vault\/[^/?#]*\/([^?#]+)/i);
  if (!uri && !vault) return;
  const files = uri ? [...uri[1].matchAll(/(?:^|&)file=([^&]*)/gi)].flatMap(file => [file[1], file[1].replace(/\+/g, " ")]) : [vault[1]];
  return files.map(path => {
    try { path = decodeURIComponent(path); } catch { /* Keep an invalid encoded path literal. */ }
    return normalizeReference(path);
  });
}

function markdownReference(ref, hex, decimal, name) {
  if (name) return htmlReference(`${name};`) ?? ref;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return String.fromCodePoint(code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
}

function isPrivateReference(value, privacy) {
  if (!privacy) return false;
  // Obsidian paths are exact; a public root note wins over a private basename.
  const privateKey = key => privacy.exact.has(key) && (key.includes("/") || !privacy.publicRoots.has(key));
  // The reading of every reference may only add: the reading below still decides when it finds nothing.
  if (obsidianFileKeys(value, true)?.some(privateKey)) return true;
  const keys = obsidianFileKeys(value);
  if (keys) return keys.some(privateKey);
  const key = normalizeReference(value);
  if (privacy.exact.has(key)) return true;
  const base = key.split("/").pop();
  return Boolean(base && privacy.exact.has(base));
}

function scrubPrivateText(value, privacy) {
  if (typeof value !== "string" || !privacy) return value;
  let text = value.replace(/!?\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, (match, target) =>
    isPrivateReference(target, privacy) ? "[private reference omitted]" : match);
  text = text.replace(/^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(<[^>\n]+>|[^\s]+)(?:[ \t]+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\((?:\\.|[^()\\\n])*\)))?[ \t]*\r?$/gm, (match, target) =>
    !/^<?(?!obsidian:)[a-z][a-z0-9+.-]*:/i.test(target) && isPrivateReference(target, privacy) ? "[private reference omitted]" : match);
  text = text.replace(/!?\[[^\]]*\]\((<[^>]+>|[^\s)]+)\s+(?:'(?:\\.|[^'\\\n])*'|\((?:\\.|[^()\\\n])*\))\)/g, (match, target) =>
    !/^<?(?!obsidian:)[a-z][a-z0-9+.-]*:/i.test(target) && isPrivateReference(target, privacy) ? "[private reference omitted]" : match);
  text = text.replace(/!?\[([^\]]*)\]\(([^)]+)\)/g, (match, label, target) =>
    isPrivateReference(target, privacy) ? "[private reference omitted]" : match);
  text = text.replace(/`([^`\n]+)`/g, (match, target) =>
    isPrivateReference(target, privacy) ? "[private reference omitted]" : match);
  text = text.replace(/<obsidian:\/\/(?:open\?|vault\/)[^\s<>]*>|obsidian:\/\/(?:open\?|vault\/)[^\s<>`"'\]]*/gi, match => {
    if (isPrivateReference(match, privacy)) return "[private reference omitted]";
    // A link in prose may end a bracket, a sentence or emphasis: retry without each trailing mark in turn
    // (a private name may end in one) and keep what was taken off.
    let target = match;
    while (/[).,;:!?*_]$/.test(target)) {
      target = target.slice(0, -1);
      if (isPrivateReference(target, privacy)) return "[private reference omitted]" + match.slice(target.length);
    }
    return match;
  });
  text = text.split("\n").map((line) => {
    if (/^\s*(?:>\s*)?(?:derived from|copied from|source note|source path|provenance)\s*:?\s*/i.test(line)
      && privacy.names.some(({ pattern }) => pattern.test(line))) return "[private reference omitted]";
    const field = line.match(/^\s*(?:[-*]\s*)?(?:molbio[-_]id|(?:source|parent|input|output|artifact|provenance)[-_ ]?(?:path|note|id)?)\s*:\s*(.+)$/i);
    if (field && isPrivateReference(field[1].replace(/^['"]|['"]$/g, ""), privacy)) return "[private reference omitted]";
    return line;
  }).join("\n");
  if (privacy.prosePattern) text = text.replace(privacy.prosePattern, "[private reference omitted]");
  return text;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function* buildTextMatcherSteps(values, progress) {
  const nodes = [{ next: new Map(), fail: 0, output: [] }];
  for (const value of values) {
    let state = 0;
    for (const char of value) {
      let next = nodes[state].next.get(char);
      if (next === undefined) {
        next = nodes.length;
        nodes[state].next.set(char, next);
        nodes.push({ next: new Map(), fail: 0, output: [] });
      }
      state = next;
    }
    nodes[state].output.push(value);
    yield progress();
  }
  const queue = [...nodes[0].next.values()];
  for (let index = 0; index < queue.length; index++) {
    const state = queue[index];
    for (const [char, next] of nodes[state].next) {
      let fail = nodes[state].fail;
      while (fail && !nodes[fail].next.has(char)) fail = nodes[fail].fail;
      nodes[next].fail = nodes[fail].next.get(char) ?? 0;
      nodes[next].output.push(...nodes[nodes[next].fail].output);
      queue.push(next);
    }
    if (index % 256 === 0) yield progress();
  }
  const find = (text, accept) => {
    let state = 0;
    // accept depends on the matched value, not its position. In particular,
    // a rejected reference label must not trigger whole-note work per hit.
    const checked = new Set();
    for (const char of text) {
      while (state && !nodes[state].next.has(char)) state = nodes[state].fail;
      state = nodes[state].next.get(char) ?? 0;
      for (const value of nodes[state].output) {
        if (checked.has(value)) continue;
        checked.add(value);
        if (accept(value)) return value;
      }
    }
    return undefined;
  };
  return {
    find,
    scan(text, visit) {
      let state = 0;
      for (const char of text) {
        while (state && !nodes[state].next.has(char)) state = nodes[state].fail;
        state = nodes[state].next.get(char) ?? 0;
        for (const value of nodes[state].output) visit(value);
      }
    },
  };
}

function isRawSequenceField(key) {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/[.]/g, " ");
  return /^(?:dna|rna|seq|protein|peptide)$/i.test(words)
    || SEQUENCE_KEY.test(words) && !/(?:hash|checksum)/i.test(key);
}

function normalizeVaultPath(value) {
  return clean(value).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function firstString(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function stringList(value) {
  const values = Array.isArray(value) ? value : value == null ? [] : [value];
  return values.flatMap((entry) => {
    if (typeof entry === "string") return entry.split(",").map((part) => part.trim()).filter(Boolean);
    if (typeof entry === "number") return [String(entry)];
    return [];
  });
}

function basenameWithoutExtension(path) {
  return clean(path).split("/").pop()?.replace(/\.md$/i, "") ?? "";
}

function slugify(value) {
  return clean(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
}

function toSnakeCase(value) {
  return clean(value).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[-\s]+/g, "_").toLowerCase();
}

function humanize(value) {
  const text = clean(value).replace(/[_-]+/g, " ");
  // A "molbio_" key reads "MolBio …", the product's own spelling.
  return text ? (text[0].toUpperCase() + text.slice(1)).replace(/^Molbio\b/, "MolBio") : "Value";
}

function formatMarkdownValue(value) {
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (value && typeof value === "object") return `\`${JSON.stringify(value)}\``;
  return String(value);
}

function countBy(values, selector) {
  const out = {};
  for (const value of values) {
    const key = selector(value);
    out[key] = (out[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function clean(value) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function stableTextHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Quote one argument for a POSIX shell; arguments of plain path characters stay bare. */
export function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'"'"'`)}'`;
}
