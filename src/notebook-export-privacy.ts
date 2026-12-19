import { hasInlinePrivateTagInMarkdown } from "../addons/gbrain/src/notebook-privacy.mjs";
import { hasPublicFragmentEvidence } from "../addons/gbrain/src/fragment-evidence-privacy.mjs";
/**
 * Public notebook-export projection.
 *
 * This boundary is deliberately narrow. It removes schema-declared private
 * artifact entries from an otherwise public note, and rejects known private
 * note dependencies or native evidence that embeds a private historical
 * source. It does not attempt generic secret detection and never rewrites a
 * native operation witness in place.
 */

import {
  createPublicSequenceIndex as createSharedPublicSequenceIndex,
  addPublicSequenceNote,
  finishPublicSequenceIndex,
  privateSequenceKmersOutsideWhitelist,
  publicSequenceSourcesByPath,
  privateSequenceMatches,
  publicReferenceProseSource,
  publicReferenceProseValue as sharedPublicReferenceProseValue,
  sequenceMolecules as sharedSequenceMolecules,
  exactPublicDnaSpans,
} from "../addons/gbrain/src/public-sequence-policy.mjs";
import { classifyNotebookKind } from "./notebook-classify";
import { SAMPLE_PLASMIDS } from "./sample-plasmids";
import { CURATED_PUBLIC_SEQUENCES } from "../addons/gbrain/src/public-sequence-corpus.mjs";
import { privateSourceBiologicalSequenceRuns as readPrivateBiologicalSequenceRuns } from "../addons/gbrain/src/private-sequence-evidence.mjs";
import {
  PRIVATE_DNA_WIDTH,
  withholdGenBankArchives as sharedWithholdGenBankArchives,
  projectGenBankArchives as sharedProjectGenBankArchives,
  maskFencedCode as sharedMaskFencedCode,
  indentedCodeRanges,
  readGenBankArchiveEvidence,
  privateGenBankArchiveReviewReason,
  biologicalSequenceKmers,
  privateBiologicalSequenceMatches,
  privateBiologicalSequenceMatchWitness,
} from "../addons/gbrain/src/genbank-archive-privacy.mjs";
import {
  privateProseSpans as sharedPrivateProseSpans,
  privateFrontmatterProseSpans as sharedPrivateFrontmatterProseSpans,
  normalizePrivateProse,
  distinctivePrivateIdentifiers as sharedDistinctivePrivateIdentifiers,
  PUBLIC_SOURCE_IDENTIFIER_LABELS,
  normalizePrivateProseWithOffsets,
  distinctivePrivateHeadings as sharedDistinctivePrivateHeadings,
  isCommonShortPrivateIdentity,
  privateReferenceLinks,
  publicReferenceRanges as sharedPublicReferenceRanges,
  privateProseExactTerms as sharedPrivateProseExactTerms,
  addPrivateRuns,
  privateRunRanges as sharedPrivateRunRanges,
  privateRunTexts as sharedPrivateRunTexts,
  privateFrontmatterRunTexts as sharedPrivateFrontmatterRunTexts,
} from "../addons/gbrain/src/private-prose.mjs";
import {
  decodedPrivacyText as sharedDecodedPrivacyText,
  publishedPrivacyText,
  isUrlOnlyProse,
  stripMarkdownComments,
  privacyYamlBodies as sharedPrivacyYamlBodies,
} from "../addons/gbrain/src/markdown-plain-text.mjs";
import { redactCredentialUrls } from "../addons/gbrain/src/artifact-url-privacy.mjs";
import { isResearchArtifactPrivate, isResearchFrontmatterPrivate, isResearchObjectPrivate } from "./notebook-research";
import { KEYS_BY_KIND, MSA_VERIFICATION_SNAPSHOT_KEYS } from "./molbio-relation-keys";
import { mutateSourceFrontmatter, parseSourceFrontmatter } from "./util/source-frontmatter";
import { computeVaultRevision, isVaultRevision } from "./vault-revision";
import { locatePlasmidBlock, readPlasmidSequenceContext, yamlParseSource } from "./plasmid/feature-yaml";
import { reverseComplement, translate } from "./plasmid/bio";
import { readCloningNoteMetadata, readStoredCloningNoteMetadata, writeCloningNoteMetadata } from "./cloning-note-metadata";
import { portableSavedDigestFragmentRecord, readSavedDigestFragment } from "./plasmid/digest-handoff";
import { SANGER_SOURCE_FIELDS as REVIEW_SOURCE_FIELDS } from "./plasmid/sanger-source-revision";
import type { AbifArtifactAttestation } from "./plasmid/ab1-attest";
import { portableSourcePathReason } from "./portable-path";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "./plasmid/yaml-browser";
import { createNotebookExportLinkpathResolver } from "./notebook-export-link-resolution";
import { isAgentLedgerPath } from "./agent-write-ledger";

// The shared JavaScript text helpers return UTF-16 offsets into the source.
// Keep those offsets distinct from the normalized text used during matching.
interface MappedPrivacyText {
  text: string;
  originalOffset: (offset: number, end?: boolean) => number;
}
interface PrivacyTextRange {
  start: number;
  end: number;
}
interface PrivacyLinkRange extends PrivacyTextRange {
  destination: string;
  image?: boolean;
}
type PrivacyFrontmatter = Record<string, unknown> | null;
type SourceMolecule = Parameters<typeof import("../addons/gbrain/src/public-sequence-policy.mjs").isVerifiedPublicMolecule>[0];
const sequenceMolecules: (source: string) => Array<SourceMolecule & PrivacyTextRange> = sharedSequenceMolecules;
const publicReferenceProseValue: (fields: PrivacyFrontmatter, policy: NotebookExportPublicSequenceWhitelist) => PrivacyFrontmatter = sharedPublicReferenceProseValue;
const projectGenBankArchives: (source: string) => { text: string; needsReview: boolean } = sharedProjectGenBankArchives;
const decodedPrivacyText: (source: string) => MappedPrivacyText = sharedDecodedPrivacyText;
const maskFencedCode: (source: string) => string = sharedMaskFencedCode;
const withholdGenBankArchives: (source: string) => string = sharedWithholdGenBankArchives;
const privacyYamlBodies: (source: string) => Iterable<MappedPrivacyText & { kind: string }> = sharedPrivacyYamlBodies;
const distinctivePrivateIdentifiers: (source: string, fields: Record<string, unknown>) => string[] = sharedDistinctivePrivateIdentifiers;
const distinctivePrivateHeadings: (source: string) => string[] = sharedDistinctivePrivateHeadings;
const privateRunRanges: (source: string, runs: Set<string>, skip?: (start: number, end: number) => boolean) => PrivacyTextRange[] = sharedPrivateRunRanges;
const privateProseSpans: (source: string) => string[] = sharedPrivateProseSpans;
const privateFrontmatterProseSpans: (fields: PrivacyFrontmatter) => string[] = sharedPrivateFrontmatterProseSpans;
const privateRunTexts: (source: string) => string[] = sharedPrivateRunTexts;
const privateFrontmatterRunTexts: (fields: PrivacyFrontmatter) => string[] = sharedPrivateFrontmatterRunTexts;
const privateProseExactTerms: (span: string) => string[] = sharedPrivateProseExactTerms;
const publicReferenceRanges: (text: MappedPrivacyText & { links: PrivacyLinkRange[] }, links: Set<string>) => PrivacyLinkRange[] = sharedPublicReferenceRanges;

export const BUILT_IN_PUBLIC_SEQUENCE_CORPUS: readonly string[] = CURATED_PUBLIC_SEQUENCES;
export const BUILT_IN_PUBLIC_REFERENCE_NAMES = new Set([
  ...SAMPLE_PLASMIDS.map((sample) => sample.id),
  "pET28a",
  "M13_fwd",
  "M13_rev",
  // Public identifiers in the distributed pUC19 reference (M77789.2).
  "pMB1",
  // Public Swiss-Prot accessions on bundled starter-vault vector features (LacI, Rop, TetA, AmpR).
  "P03023",
  "P03051",
  "P02981",
  "P62593",
  // Exact public pUC19 records distributed with M77789.2; added fields remain private evidence.
  ...[
    ["lacz", "lacZ-α", 216, 539, "+", "CDS"],
    ["lac_prom", "lac promoter", 142, 177, "+", "promoter"],
    ["m13_fwd", "M13 fwd", 290, 306, "-", "primer_bind"],
    ["mcs", "MCS", 233, 289, "+", "misc_feature"],
    ["m13_rev", "M13 rev", 204, 220, "+", "primer_bind"],
    ["ampr", "AmpR", 885, 1745, "+", "CDS"],
    ["amp_prom", "AmpR promoter", 780, 884, "+", "promoter"],
    ["pmb1", "pMB1 ori", 1916, 2504, "+", "rep_origin"],
  ].flatMap(([id, ...fields]) => {
    const record = [`mbf_sample_puc19_${id}`, ...fields];
    return [String(record[0]), String(record[1]), JSON.stringify(record)];
  }),
]);

export type NotebookExportPrivacyErrorCode =
  | "private-reference"
  | "private-historical-source"
  | "malformed-native-evidence"
  | "unsafe-public-projection";

export class NotebookExportPrivacyError extends Error {
  readonly code: NotebookExportPrivacyErrorCode;
  readonly sourcePath: string;
  readonly target?: string;

  constructor(
    code: NotebookExportPrivacyErrorCode,
    sourcePath: string,
    message: string,
    target?: string,
  ) {
    super(message);
    this.name = "NotebookExportPrivacyError";
    this.code = code;
    this.sourcePath = sourcePath;
    this.target = target;
  }
}

/** The ledger covers every project, so Include private never authorizes its export. */
export function assertNotebookExportNotAgentLedger(path: string): void {
  if (isAgentLedgerPath(path, "ledger")) {
    throw new NotebookExportPrivacyError("unsafe-public-projection", path,
      `Cannot share ${path}: the agent ledger contains vault-wide private history and is excluded from every package, even when private notes are included.`, path);
  }
}

export interface NotebookExportPrivateReference {
  path: string;
  id?: string;
  title?: string;
  aliases?: readonly string[];
  /** Captured private source text is used only for in-memory quote detection. */
  privateText?: string;
  /** In-memory, per-export public sequence k-mers used to avoid common-backbone false positives. */
  publicSequenceWhitelist?: NotebookExportPublicSequenceWhitelist;
  /** Public built-in names are not private identities when they also occur in an excluded note. */
  publicIdentityWhitelist?: ReadonlySet<string>;
  /** Notes, and files made from them, that dropped their link to this private
   * note. They withhold all of its sequence, public catalogue spans included. */
  withheldFrom?: readonly string[];
  /** Of `withheldFrom`, the notes that name a title a shared
   * note also carries, and the notes made from those. */
  sharedTitleFrom?: readonly string[];
  sharedTitleThrough?: readonly string[];
  /** The IDs, titles, file names and aliases of the notes in `withheldFrom`,
   * as keys: a primer's template can name a note by any of them. */
  withheldNames?: readonly string[];
}

const capturedPrivateReferences = new WeakSet<object>();
interface PublishedNoteContext {
  paths: ReadonlySet<string>;
  resolve: NotebookExportLinkpathResolver;
}
const publishedNoteContexts = new WeakMap<object, PublishedNoteContext>();

/** A planner owns these immutable inputs for its synchronous traversal. Mutable
 * caller whitelists retain content checks at every public matcher boundary. */
export function snapshotNotebookExportPrivateReferences(
  references: readonly NotebookExportPrivateReference[],
  publishedNotePaths?: readonly string[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): readonly NotebookExportPrivateReference[] {
  const mutable = references.some(reference => reference.publicSequenceWhitelist || reference.publicIdentityWhitelist);
  if (mutable && !publishedNotePaths) return references;
  const snapshot = mutable ? [...references] : Object.freeze(references.map(reference => Object.freeze({
    ...reference,
    aliases: reference.aliases ? Object.freeze([...reference.aliases]) : undefined,
  })));
  if (!mutable) capturedPrivateReferences.add(snapshot);
  const paths = publishedNotePaths ? [...publishedNotePaths] : undefined;
  const context = paths ? {
    paths: new Set(paths.map(referenceKey)),
    resolve: createNotebookExportLinkpathResolver(paths, resolveLinkpath),
  } : publishedNoteContexts.get(references);
  if (context) publishedNoteContexts.set(snapshot, context);
  return snapshot;
}

export interface NotebookExportPublicSequenceSource {
  path: string;
  content: string;
}

export interface NotebookExportPublicSequenceWhitelist {
  dnaKmers: ReadonlySet<string>;
  proteinKmers: ReadonlySet<string>;
  referenceEvidence?: ReturnType<typeof finishPublicSequenceIndex>["referenceEvidence"];
}

export interface NotebookExportPublicSequenceWhitelistOptions {
  yieldEvery?: number;
  yieldToMainThread?: () => Promise<void>;
}

export interface NotebookExportPrivacyDecision {
  sourcePath: string;
  line: number;
  matchedText: string;
  kind: NotebookExportPlainTextOccurrence["kind"];
  fieldPath?: string;
  startColumn?: number;
  endColumn?: number;
  decision: "include-public-sequence" | "include-mentioned-text" | "withhold";
}

export interface NotebookExportReferenceOmission {
  sourcePath: string;
  target: string;
}

/** Resolve a normalized Obsidian linkpath to its vault-relative note path. */
export type NotebookExportLinkpathResolver = (linkpath: string, sourcePath: string) => string | undefined;

/** Adapt Obsidian's MetadataCache without making the export planner depend on Obsidian. */
export function notebookExportLinkpathResolver(metadataCache: unknown): NotebookExportLinkpathResolver | undefined {
  if (!isRecord(metadataCache) || typeof metadataCache.getFirstLinkpathDest !== "function") return undefined;
  const getFirstLinkpathDest = metadataCache.getFirstLinkpathDest as (
    linkpath: string,
    sourcePath: string,
  ) => { path?: unknown } | null;
  return (linkpath, sourcePath) => {
    const destination = getFirstLinkpathDest.call(metadataCache, linkpath, sourcePath);
    return destination && typeof destination.path === "string" ? destination.path : undefined;
  };
}

interface PrivateReferenceArtifactFact {
  path?: string;
  href?: string;
  filename?: string;
  name?: string;
  label?: string;
  id?: string;
  private?: boolean;
  sensitivity?: import("./notebook-research").ResearchSensitivity;
}

interface PrivateReferenceNoteFact {
  path: string;
  private?: boolean;
  aliases?: readonly string[];
  content?: string;
  object: {
    id?: string;
    title: string;
    private?: boolean;
    sensitivity?: import("./notebook-research").ResearchSensitivity;
    artifacts?: readonly PrivateReferenceArtifactFact[];
  };
  operationReport?: { artifacts?: readonly PrivateReferenceArtifactFact[] };
}

interface PrivateReferenceFileFact {
  path: string;
  private?: boolean;
  artifact?: PrivateReferenceArtifactFact;
}

export function collectNotebookExportPrivateReferences<Note extends PrivateReferenceNoteFact>(
  notes: readonly Note[],
  files: readonly PrivateReferenceFileFact[],
  known: readonly NotebookExportPrivateReference[] = [],
  noteIsPrivate?: (note: Note) => boolean,
  privateArtifacts: readonly PrivateReferenceArtifactFact[] = [],
): NotebookExportPrivateReference[] {
  const references = [...known, ...privateArtifacts.flatMap(artifact => {
    const path = artifact.path ?? artifact.filename ?? artifact.name;
    return path ? [{ path, id: artifact.id, title: artifact.name ?? artifact.filename }] : [];
  })];
  for (const note of notes) {
    if (isAgentLedgerPath(note.path, "ledger")) {
      references.push({ path: note.path, privateText: "" });
      continue;
    }
    if (noteIsPrivate?.(note) ?? (note.private === true || isResearchObjectPrivate(note.object))) {
      references.push({
        path: note.path,
        id: note.object.id,
        title: note.object.title,
        aliases: note.aliases,
        privateText: note.content,
        // Keep per-export public exemptions when the known reference captures
        // these exact private bytes, including a reachable private source.
        ...known.find(reference => reference.path === note.path && reference.privateText === note.content),
      });
    }
    for (const artifact of [...(note.object.artifacts ?? []), ...(note.operationReport?.artifacts ?? [])]) {
      if (!isResearchArtifactPrivate(artifact)) continue;
      const path = artifact.path ?? artifact.href ?? artifact.filename ?? artifact.name ?? artifact.label ?? "";
      references.push({ path, id: artifact.id, title: artifact.name ?? artifact.label });
    }
  }
  for (const file of files) {
    if (!isAgentLedgerPath(file.path, "ledger") && !file.private && !(file.artifact && isResearchArtifactPrivate(file.artifact))) continue;
    references.push({ path: file.path, id: file.artifact?.id, title: file.artifact?.name });
  }
  return references.map(reference => isAgentLedgerPath(reference.path, "ledger")
    ? { ...reference, privateText: "" } : reference);
}

/** A private copy that kept a shared note's ID cannot make that ID private:
 * the shared note carries it. The copy's name, path and text still are. */
export function releaseSharedNotebookExportId(reference: NotebookExportPrivateReference, publicIds: ReadonlySet<string>): void {
  if (!reference.id || !publicIds.has(reference.id)) return;
  reference.publicIdentityWhitelist = new Set([...reference.publicIdentityWhitelist ?? [], reference.id]);
  reference.id = undefined;
}

const LINEAGE_KEYS = new Set((["parent", "derived", "source", "op-input"] as const).flatMap((kind) => KEYS_BY_KIND[kind]));

type LineageNote = { path: string; content?: string; object: { id?: string; title?: string } };
interface LineageFact {
  path: string; content?: string; id?: string; title?: string;
  /** The note's own path, and its ID, title and file name, as keys. */
  own: string; names: readonly string[];
  /** Its aliases, as keys: a primer's template can name it by one. */
  aliases: readonly string[];
  lineage: ReadonlySet<string>; links: ReadonlySet<string>;
}
/** A plan's notes' lineage names, read once: reading parses every note. */
export type NotebookExportLineageCache = Map<object, LineageFact>;
const lineageKey = (value = "") => value.trim().replace(/\.md$/i, "").toLocaleLowerCase("en-US");

/** Read what a note names as its parents and links into `cache`, once per
 * plan, so a large plan can do it in short tasks. */
export function readNotebookExportLineage(note: LineageNote, resolveLinkpath: NotebookExportLinkpathResolver | undefined, cache: NotebookExportLineageCache): LineageFact {
  const cached = cache.get(note);
  if (cached && cached.content === note.content && cached.path === note.path && cached.id === note.object.id && cached.title === note.object.title) return cached;
  const resolve = (target: string) => {
    try { return resolveLinkpath?.(target, note.path); } catch { return undefined; /* the target as written still counts */ }
  };
  const keysOf = (values: readonly string[]) => new Set(values.flatMap(value => extractNotebookReferenceTargets(value)
    .flatMap(target => [lineageKey(target), lineageKey(resolve(target))])));
  const source = note.content ?? "";
  const frontmatter = parseSourceFrontmatter(source).frontmatter ?? {};
  const aliases: unknown[] = Array.isArray(frontmatter.aliases) ? frontmatter.aliases : typeof frontmatter.aliases === "string" ? frontmatter.aliases.split(/[,;\n]+/) : [];
  const fact = { path: note.path, content: note.content, id: note.object.id, title: note.object.title, own: lineageKey(note.path),
    names: [note.object.id, note.object.title, basename(note.path)].map(value => lineageKey(value)),
    aliases: aliases.flatMap(alias => typeof alias === "string" && alias.trim() ? [lineageKey(alias)] : []),
    lineage: keysOf(lineageValues(source, frontmatter)), links: keysOf(markdownReferenceTargetsOutsideFences(source)) };
  cache.set(note, fact);
  return fact;
}

/** The values a note's lineage Properties and cloning inputs hold. */
function lineageValues(source: string, frontmatter = parseSourceFrontmatter(source).frontmatter ?? {}): string[] {
  const values: string[] = [];
  const add = (value: unknown, depth = 0): void => {
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) for (const item of value) add(item, depth);
    else if (isRecord(value) && depth < 4) for (const [field, child] of Object.entries(value)) if (/^(?:source|note)?(?:path|id)$|^source$/i.test(field)) add(child, depth + 1);
  };
  for (const [field, value] of Object.entries(frontmatter)) if (LINEAGE_KEYS.has(field)) add(value);
  const cloning = readStoredCloningNoteMetadata(source);
  add(cloning["molbio-input-fragments"]);
  add(cloning["molbio-source-revisions"]);
  return values;
}

/** Agent route: the targets in a note's lineage that name a
 * private note only by a title or alias a shared note also carries. The route
 * drops these links itself, as Share's "Export without this link" does. None
 * when the note names it by path or ID, or outside lineage: those still stop. */
export function notebookExportSharedTitleLineageTargets(
  source: string,
  sourcePath: string,
  reference: NotebookExportPrivateReference,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): string[] {
  const key = lineageKey;
  if (!reference.sharedTitleFrom?.some(path => key(path) === key(sourcePath))) return [];
  const firm = new Set([reference.path, reference.id].map(name => key(name)).filter(Boolean));
  const titles = new Set([reference.title, ...reference.aliases ?? []].map(name => key(name)).filter(Boolean));
  const targets = new Set<string>();
  try {
    for (const target of lineageValues(source).flatMap(value => extractNotebookReferenceTargets(value))) {
      const resolved = resolveLinkpath?.(target, sourcePath);
      const names = [key(target), key(resolved)].filter(Boolean);
      if (names.some(name => firm.has(name))) return [];
      // Only a title that stops Share: the dialog drops no other link.
      if (!names.some(name => titles.has(name)) || !matchesPrivateReference(target, [reference], sourcePath, resolveLinkpath)) continue;
      // A title that resolves to no note is not known to name a shared one.
      if (!resolved) return [];
      targets.add(target);
    }
    if (!targets.size) return [];
    // Any other field that names the private note keeps the stop.
    let rest = mutateSourceFrontmatter(source, frontmatter => {
      for (const field of Object.keys(frontmatter)) if (LINEAGE_KEYS.has(field)) delete frontmatter[field];
    });
    const { "molbio-input-fragments": fragments, "molbio-source-revisions": revisions, ...cloning } = readStoredCloningNoteMetadata(rest);
    if (fragments !== undefined || revisions !== undefined) {
      rest = writeCloningNoteMetadata(rest, cloning);
      // A saved product's generated "Derived from [[...]]." line, right after
      // its H1, is lineage too: its links that name a recorded parent.
      const recorded = new Set(lineageValues(source, {}).flatMap(value => extractNotebookReferenceTargets(value)).map(name => key(name)));
      const h1 = /^# [^\n]*\n/m.exec(rest), at = h1 ? h1.index + h1[0].length : 0;
      if (h1) rest = rest.slice(0, at) + rest.slice(at).replace(/^([ \t]*\n)(Derived from \[\[[^\]\n]+\]\](?:, \[\[[^\]\n]+\]\])*\.)(?=[ \t]*(?:\n|$))/, (_, gap: string, line: string) => gap + line
        .replace(/\[\[([^\]|#\n]+)[^\]\n]*\]\]/g, (link, target: string) => recorded.has(key(target)) && [...targets].some(name => key(name) === key(target)) ? "" : link));
    }
    projectPublicNotebookExportNote({ sourcePath, content: rest, excludedPrivateReferences: [{ ...reference, privateText: undefined }], resolveLinkpath });
  } catch {
    return [];
  }
  return [...targets];
}

/** A note that links a private note withholds all of that
 * note's sequence, public catalogue spans included, and so does every note
 * made from it, however many steps on, and the files made from those notes.
 * A link is a dropped link (`omissions`), a lineage Property or cloning input
 * that names the note by link, path, ID or title, or a body link. Every other
 * note keeps the public-span exemption. */
export function withholdOmittedPrivateSequences(
  references: NotebookExportPrivateReference[],
  omissions: readonly NotebookExportReferenceOmission[] = [],
  pathsOf: (sourcePath: string) => string[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
  notes: readonly LineageNote[] = [],
  lineage: NotebookExportLineageCache = new Map(),
): NotebookExportPrivateReference[] {
  const key = lineageKey;
  if (!references.some(reference => reference.privateText)) return references;
  const privatePaths = new Set(references.map(reference => key(reference.path)));
  const resolve = (target: string, sourcePath: string) => {
    try { return resolveLinkpath?.(target, sourcePath); } catch { return undefined; /* the target as written still counts */ }
  };
  const keysOf = (values: readonly string[], sourcePath: string) => new Set(values.flatMap(value => extractNotebookReferenceTargets(value)
    .flatMap(target => [key(target), key(resolve(target, sourcePath))])));
  const facts = notes.flatMap(note => {
    const cached = lineage.get(note);
    return privatePaths.has(cached?.path === note.path ? cached.own : key(note.path)) ? [] : [{ ...readNotebookExportLineage(note, resolveLinkpath, lineage), note }];
  });
  // Index the names once: which notes name each one, as a parent or a link.
  const byName = new Map<string, number[]>(), byParent = new Map<string, number[]>(), byOwn = new Map<string, number>(), carriers = new Map<string, number[]>();
  const index = (map: Map<string, number[]>, name: string, at: number) => {
    if (!name) return;
    const list = map.get(name);
    if (list) list.push(at); else map.set(name, [at]);
  };
  facts.forEach((fact, at) => {
    if (!byOwn.has(fact.own)) byOwn.set(fact.own, at);
    for (const name of fact.names.slice(0, 2)) index(carriers, name, at);
    for (const name of fact.lineage) { index(byName, name, at); index(byParent, name, at); }
    for (const name of fact.links) index(byName, name, at);
  });
  // The notes that name any of `names`, in note order.
  const namedBy = (map: Map<string, number[]>, names: ReadonlySet<string>) => [...new Set([...names].flatMap(name => map.get(name) ?? []))].sort((a, b) => a - b).map(at => facts[at]);
  // A dropped link that takes nothing out of its note (stale, or never
  // there) is no link.
  const dropped = omissions.filter(({ sourcePath, target }) => {
    const source = notes.find(note => key(note.path) === key(sourcePath))?.content;
    const identity = references.find(reference => [target, resolve(target, sourcePath)].some(path => path && key(path) === key(reference.path)));
    return source === undefined || omitNotebookExportPrivateReferenceFromContent(source, sourcePath, target, resolveLinkpath, identity) !== source;
  });
  // An ID that a shared note also carries names that note.
  const shared = new Set(facts.flatMap(({ names }) => names));
  return references.map(reference => {
    if (!reference.privateText) return reference;
    const names = new Set([reference.path, ...[reference.id].filter(name => !shared.has(key(name)))].map(name => key(name)));
    // A title or alias a shared note also carries is ambiguous.
    // It withholds as if it named this note, and the Left out line says why.
    const titles = new Set<string>();
    for (const name of [reference.title, ...reference.aliases ?? []].map(name => key(name))) (shared.has(name) ? titles : names).add(name);
    // Notes the caller already found, through notes outside this package.
    const before = new Set([...reference.sharedTitleFrom ?? [], ...reference.sharedTitleThrough ?? []].map(path => key(path)));
    const withheld = new Map((reference.withheldFrom ?? []).filter(path => !before.has(key(path))).map(path => [key(path), path]));
    for (const { sourcePath, target } of dropped) if ([...keysOf([target], sourcePath)].some(name => names.has(name))) withheld.set(key(sourcePath), sourcePath);
    for (const fact of namedBy(byName, names)) withheld.set(fact.own, fact.note.path);
    // Then every note made from one of those, however many steps on.
    const close = (from: number) => {
      const made = [...withheld.keys()];
      for (let at = from; at < made.length; at++) {
        const parentNote = facts[byOwn.get(made[at]) ?? -1]?.note;
        // An ID or title names this note only if no note outside the withheld
        // ones carries it too; otherwise its path must.
        const own = (name: string) => (carriers.get(name) ?? []).every(carrier => withheld.has(facts[carrier].own)) ? name : "";
        const parent = new Set([made[at], own(key(parentNote?.object.id)), own(key(parentNote?.object.title))]);
        for (const fact of namedBy(byParent, parent)) if (!withheld.has(fact.own)) {
          withheld.set(fact.own, fact.note.path);
          made.push(fact.own);
        }
      }
    };
    close(0);
    const firm = withheld.size;
    const direct = new Set<string>();
    for (const path of reference.sharedTitleFrom ?? []) if (!withheld.has(key(path))) { withheld.set(key(path), path); direct.add(key(path)); }
    for (const path of reference.sharedTitleThrough ?? []) if (!withheld.has(key(path))) withheld.set(key(path), path);
    for (const fact of namedBy(byName, titles)) if (!withheld.has(fact.own)) { withheld.set(fact.own, fact.note.path); direct.add(fact.own); }
    close(firm);
    if (!withheld.size) return reference;
    const ambiguous = [...withheld].slice(firm);
    return {
      ...reference,
      withheldFrom: [...withheld.values()].flatMap(pathsOf),
      withheldNames: [...new Set([...reference.withheldNames ?? [], ...[...withheld.keys()].flatMap(own => {
        const fact = facts[byOwn.get(own) ?? -1];
        return fact ? [...fact.names, ...fact.aliases] : [];
      })])].filter(Boolean),
      ...ambiguous.length ? {
        sharedTitleFrom: ambiguous.filter(([name]) => direct.has(name)).map(([, path]) => path),
        sharedTitleThrough: ambiguous.filter(([name]) => !direct.has(name)).map(([, path]) => path),
      } : {},
    };
  });
}

export interface PublicNotebookExportProjectionInput {
  /** Only a captured, included public source may accompany saved end chemistry. */
  resolvePublicDigestSourcePath?: (target: string, sourcePath: string) => string | null;
  sourcePath: string;
  content?: string;
  bytes?: ArrayBuffer | Uint8Array;
  /** Structured references already resolved by the export graph. */
  blockedReferenceTargets?: readonly string[];
  /** Object fields that are serialized outside the captured Markdown. */
  referenceTexts?: readonly string[];
  /** Excluded private identities used to inspect body links and native sources. */
  excludedPrivateReferences?: readonly NotebookExportPrivateReference[];
  /** Obsidian resolver used to check references in unrecognized metadata fields. */
  resolveLinkpath?: NotebookExportLinkpathResolver;
  /** Structured object properties serialized outside the captured Markdown. */
  structuredReferences?: readonly unknown[];
  /** True for MolBio-authored report text that may be redacted in the copy. */
  generatedText?: boolean;
  /** Source field identifier used to bind match decisions to this projection. */
  privacyFieldPath?: string;
  /** Exact per-occurrence user choices. Unanswered matches are redacted in public projections. */
  privacyDecisions?: readonly NotebookExportPrivacyDecision[];
  /** The DNA the package's public notes ship. A listed primer
   * that holds other bases of a withheld private note leaves the copy. */
  shippedDna?: () => readonly string[];
  /** Planner decisions refer to the comment-free public copy. Native evidence
   * is still validated against the authoritative original before this step. */
  commentFreeReview?: boolean;
  /** Parsed from the exact source revision by the vault snapshot collector. */
  frontmatterSnapshot?: {
    revision: string;
    present: boolean;
    frontmatter: Record<string, unknown> | null;
  };
}

export interface PublicNotebookExportProjection {
  content?: string;
  bytes?: Uint8Array;
  redacted: boolean;
  /** An unrecognised archive wrapper forced withholding through EOF. */
  archiveNeedsReview?: boolean;
  digestEndsWithheld?: boolean;
  /** Primer records left out: designed on a private note, or on bases a note took from one. */
  primersWithheld?: { onPrivate: number; onBases: number; onSharedTitle?: number; onDna?: number; sharedPaths?: readonly string[] };
  /** Ambiguous private identities retained for the explicit Export anyway review. */
  reviewOccurrences?: NotebookExportPlainTextOccurrence[];
  /** Bases a sequence: field ships as N that were not N in the note. */
  maskedBases?: number;
}

export interface NotebookExportPlainTextOccurrence {
  sourcePath: string;
  line: number;
  matchedText: string;
  kind: "note-text" | "file-name";
  /** The exact public-copy field that contains this match. */
  fieldPath?: string;
  /** UTF-16 columns within `line`, used to redact only the chosen occurrence. */
  startColumn?: number;
  endColumn?: number;
  /** In-memory explanation shown in the privacy review; omitted from package manifests. */
  privateReferencePath?: string;
  privateReferenceTitle?: string;
  matchReason?: string;
  /** Present only for DNA/protein sequence matches; those require a specific user decision. */
  biologicalSequence?: true;
  /** Bases this note took from a private note: always withheld, with no choice. */
  withheld?: true;
}

export interface PublicNotebookExportArtifactInput {
  sourcePath: string;
  content?: string;
  bytes?: ArrayBuffer | Uint8Array;
  excludedPrivateReferences?: readonly NotebookExportPrivateReference[];
  /** UI exports may defer plain-text review matches to the per-match consent list. */
  deferPlainTextReview?: boolean;
  resolveLinkpath?: NotebookExportLinkpathResolver;
}

/** Build a conservative whitelist for public sequence shared by reference sources. */
export function buildNotebookExportPublicSequenceWhitelist(
  builtInSequences: readonly string[],
  publicNotes: readonly NotebookExportPublicSequenceSource[],
  privateSequences: readonly string[],
): NotebookExportPublicSequenceWhitelist {
  const index = createPublicSequenceIndex(builtInSequences, privateSequences);
  const uniqueNotes = publicSequenceSourcesByPath(publicNotes);
  for (const note of uniqueNotes.values()) addPublicSequenceNote(index, note);
  return finishPublicSequenceIndex(index);
}

/** Async variant keeps large-vault sequence indexing from monopolizing a frame. */
export async function buildNotebookExportPublicSequenceWhitelistAsync(
  builtInSequences: readonly string[],
  publicNotes: readonly NotebookExportPublicSequenceSource[],
  privateSequences: readonly string[],
  options: NotebookExportPublicSequenceWhitelistOptions = {},
): Promise<NotebookExportPublicSequenceWhitelist> {
  const index = createPublicSequenceIndex(builtInSequences, privateSequences);
  const uniqueNotes = publicSequenceSourcesByPath(publicNotes);
  const yieldEvery = Math.max(1, options.yieldEvery ?? 8);
  const yieldToMainThread = options.yieldToMainThread ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  let processed = 0;
  for (const note of uniqueNotes.values()) {
    addPublicSequenceNote(index, note);
    processed += 1;
    if (processed % yieldEvery === 0 && processed < uniqueNotes.size) await yieldToMainThread();
  }
  return finishPublicSequenceIndex(index);
}

function createPublicSequenceIndex(
  builtInSequences: readonly string[],
  privateSequences: readonly string[],
) {
  return createSharedPublicSequenceIndex(builtInSequences, privateSequences.flatMap((sequence, sourceIndex) =>
    privateBiologicalSequenceRuns(sequence).map(run => ({ ...run, sourceIndex }))), privateSequences);
}

export function isNotebookExportMarkdownArtifact(sourcePath: string, mimeType?: string): boolean {
  return /\.(?:md|markdown|mdown)$/i.test(cleanDisplayPath(sourcePath))
    || (typeof mimeType === "string" && mimeType.split(";", 1)[0].trim().toLowerCase() === "text/markdown");
}

/** These records have their own selection, row privacy and portable-field rules. */
export function structuredMarkdownAttachmentReason(path: string, content: string): string | undefined {
  const { frontmatter } = parseSourceFrontmatter(content);
  const types = [frontmatter?.["molbio-kind"], frontmatter?.kind, frontmatter?.type]
    .map(value => typeof value === "string" ? value.trim().toLowerCase().replace(/^molbio-/, "") : "");
  const kind = classifyNotebookKind({ path, content, frontmatter });
  if (kind === "inventory" || types.includes("inventory")) return "Select the stock as a notebook record to share its reviewed fields.";
  if (kind === "primer-library" || types.some(type => ["primer-library", "primer", "oligo"].includes(type))) {
    return "Select the primer record through the notebook to share its reviewed rows.";
  }
  return undefined;
}

/** True when UTF-8 bytes open with a `---` frontmatter fence (optionally after a BOM). */
function bytesStartWithFrontmatterFence(bytes: Uint8Array): boolean {
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  if (bytes[start] !== 0x2d || bytes[start + 1] !== 0x2d || bytes[start + 2] !== 0x2d) return false;
  const next = bytes[start + 3];
  return next === 0x0a || (next === 0x0d && bytes[start + 4] === 0x0a);
}

/**
 * Artifact bytes are scientific evidence and are never rewritten here. Inspect
 * only recognizable UTF-8 Markdown/native records and reject an unsafe public
 * copy. Opaque binary artifacts continue through the authoritative artifact
 * scanner unchanged.
 */
export function assertPublicNotebookExportArtifact(
  input: PublicNotebookExportArtifactInput,
): void {
  const raw = input.bytes == null ? undefined : asBytes(input.bytes);
  const path = cleanDisplayPath(input.sourcePath);
  const inspectAsText = /\.(?:md|markdown|txt|json|jsonl|csv|tsv|ya?ml|xml|html?|log|seq|fasta?|gb|gbk|gbff|genbank)$/i.test(path)
    || (raw != null && bytesContainAscii(raw, "native-cloning-operation"))
    || (raw != null && bytesStartWithFrontmatterFence(raw));
  if (!inspectAsText && input.content === undefined) return;
  let source: string;
  try {
    source = raw == null
      ? input.content ?? ""
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      path,
      `Public export blocked: text artifact ${path} is not valid UTF-8, so embedded historical-source privacy cannot be verified.`,
    );
  }
  const privateReferences = input.excludedPrivateReferences ?? [];
  for (const target of markdownReferenceTargetsOutsideFences(source)) {
    if (matchesPrivateReference(target, privateReferences, path, input.resolveLinkpath)) throw privateReferenceError(path, target);
  }
  assertNativeHistoricalSourcesPublic(source, path, privateReferences, 0, input.resolveLinkpath);
  assertStructuredReportArtifactsPublic(source, path, privateReferences, input.resolveLinkpath);
  assertCloningProvenancePublic(source, path, privateReferences, input.resolveLinkpath);
  assertReviewedSourceEvidencePublic(source, path, privateReferences, input.resolveLinkpath);
  // Judge Markdown by content as well as name: a `.txt` or extensionless file
  // (for example one typed text/markdown) can still carry `private: true`.
  const markdownByName = /\.(?:md|markdown)$/i.test(path);
  const leadingFrontmatter = !/\.(?:ya?ml)$/i.test(path) && /^\uFEFF?---\r?\n/.test(source);
  if (markdownByName || leadingFrontmatter) {
    const captured = parseSourceFrontmatter(source);
    if (markdownByName && captured.present && !captured.frontmatter) {
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        path,
        `Public export blocked: Markdown artifact ${path} has malformed frontmatter, so its privacy cannot be verified.`,
      );
    }
    if (hasInlinePrivateTagInMarkdown(source) || (captured.frontmatter && (
      isResearchFrontmatterPrivate(captured.frontmatter)
      || hasRestrictedArtifactEntries(captured.frontmatter, false, privateReferences, path, input.resolveLinkpath)
    ))) {
      throw new NotebookExportPrivacyError(
        "private-historical-source",
        path,
        `Public export blocked: Markdown artifact ${path} is marked private. Review its artifact sensitivity or remove it from public scope.`,
        path,
      );
    }
    const target = captured.frontmatter
      ? structuredPrivateReference(captured.frontmatter, privateReferences, path, input.resolveLinkpath)
      : undefined;
    if (target) throw privateReferenceError(path, target);
  }
  if (!input.deferPlainTextReview) {
    const plainMention = findNotebookExportPlainTextOccurrences(source, path, privateReferences)[0];
    if (plainMention) throw privateReferenceError(path, plainMention.matchedText);
  }
}

/** Credentials are never part of an exported URL, even when private notes are included. */
export function projectNotebookExportCredentialUrls(
  input: PublicNotebookExportProjectionInput,
): PublicNotebookExportProjection {
  const sourcePath = cleanDisplayPath(input.sourcePath);
  const raw = input.bytes == null ? undefined : asBytes(input.bytes);
  let encoding = "utf-8";
  let source: string | undefined;
  try {
    if (raw) {
      // Check UTF-32 before UTF-16LE because their BOMs share a prefix.
      if ((raw[0] === 0xff && raw[1] === 0xfe && raw[2] === 0 && raw[3] === 0)
        || (raw[0] === 0 && raw[1] === 0 && raw[2] === 0xfe && raw[3] === 0xff)) {
        throw new Error("Unsupported UTF-32 encoding");
      }
      if (raw[0] === 0xff && raw[1] === 0xfe) encoding = "utf-16le";
      else if (raw[0] === 0xfe && raw[1] === 0xff) encoding = "utf-16be";
      source = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(raw);
      // A BOM-less UTF-16/32 file can look like valid NUL-interleaved UTF-8.
      // NUL is not inspectable export text; never approve a disguised URL.
      if (source.includes("\0")) throw new Error("Ambiguous text encoding");
    } else source = input.content;
  } catch {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Export blocked: ${sourcePath} has an unsupported or malformed text encoding and cannot be inspected safely. Use valid UTF-8 or BOM-marked UTF-16.`,
    );
  }
  if (source === undefined) return { content: input.content, bytes: copyBytes(input.bytes), redacted: false };
  const archiveProjection = projectGenBankArchives(source);
  const content = redactCredentialUrls(archiveProjection.text);
  if (content !== source && encoding !== "utf-8") {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Export blocked: ${sourcePath} is ${encoding.toUpperCase()} and contains a URL with credentials. Convert it to UTF-8 before redaction.`,
    );
  }
  return {
    content,
    bytes: content === source ? copyBytes(input.bytes) ?? new TextEncoder().encode(source) : new TextEncoder().encode(content),
    redacted: content !== source,
    ...(archiveProjection.needsReview ? { archiveNeedsReview: true } : {}),
  };
}

/** A primer designed on a private note is that note's
 * sequence, and so is one designed over bases a note took from a private
 * note. Share and the agent route leave both out of a public package, and
 * one whose template's title also names a private note. */
export function primerDesignedOnPrivateNote(
  record: { templatePath?: unknown; templateName?: unknown; note?: unknown; sequence?: unknown },
  sourcePath: string,
  references: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): "private-note" | "private-bases" | "shared-title" | undefined {
  // A wikilink names its note as a path or name does.
  const unlink = (value: unknown) => typeof value === "string" ? value.replace(/^\s*\[\[([^\]|#]+)[^\]]*\]\]\s*$/, "$1") : value;
  record = { ...record, templatePath: unlink(record.templatePath), templateName: unlink(record.templateName), note: unlink(record.note) };
  // Both fields count: a stale path beside a matching name still names it.
  const targets = [record.templatePath, record.templateName].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  // A note field written as a path names the note the primer was designed on.
  const note = typeof record.note === "string" && /\/|\.md\s*$/i.test(record.note) ? record.note.trim() : "";
  if (!targets.length && !note) return undefined;
  const notes = references.filter(reference => reference.privateText && !isAgentLedgerPath(reference.path, "ledger"));
  const privatePaths = new Set(notes.map(reference => lineageKey(reference.path)));
  if (note) {
    let resolved: string | undefined;
    try { resolved = resolveLinkpath?.(note, sourcePath) ?? undefined; } catch { /* the path as written still counts */ }
    if ([note, resolved].some(path => path && privatePaths.has(lineageKey(path)))) return "private-note";
    if (!targets.length) return undefined;
  }
  // A templatePath written as the path of a shared note, not one made from a
  // private note, settles a title that note shares with a private note.
  const path = typeof record.templatePath === "string" ? record.templatePath : "";
  let firm: string | undefined;
  try { firm = path.trim() ? resolveLinkpath?.(path, sourcePath) ?? undefined : undefined; } catch { /* no firm path */ }
  const settled = firm && lineageKey(path) === lineageKey(firm) && !privatePaths.has(lineageKey(firm))
    && !notes.some(reference => reference.withheldFrom?.some(withheld => lineageKey(withheld) === lineageKey(firm))) ? [lineageKey(firm), lineageKey(basename(firm))] : [];
  const names = new Set<string>();
  let sharedTitle = false;
  for (const target of targets) {
    let resolved: string | undefined;
    try { resolved = resolveLinkpath?.(target, sourcePath) ?? undefined; } catch { /* the name as written still counts */ }
    const keys = [target, resolved].map(value => lineageKey(value));
    keys.forEach(name => names.add(name));
    const named = (values: readonly (string | undefined)[]) => values.some(name => name && keys.includes(lineageKey(name)));
    if (named(notes.flatMap(reference => [reference.path, reference.id]))) return "private-note";
    if (!named(notes.flatMap(reference => [reference.title, ...reference.aliases ?? []]))) continue;
    // A title that resolves to a shared note also names that note.
    const shared = !!resolved && !privatePaths.has(lineageKey(resolved));
    if (settled.length && (shared || keys.some(name => settled.includes(name)))) continue;
    if (shared) sharedTitle = true;
    else return "private-note";
  }
  // On a note that withholds a private note's bases: the primer's 3' end,
  // or any 20 nt of it (a Gibson tail), holds those bases.
  const primer = typeof record.sequence === "string" ? record.sequence.toUpperCase().replace(/[^ACGTU]/g, "").replace(/U/g, "T") : "";
  const parts = [primer.slice(-Math.min(primer.length, 15))].filter(part => part.length >= 12);
  for (let at = 0; at + 20 <= primer.length; at++) parts.push(primer.slice(at, at + 20));
  if (parts.length && notes.some(reference => (reference.withheldFrom?.some(path => names.has(lineageKey(path))) || reference.withheldNames?.some(name => names.has(name)))
    && privateReferenceEvidence(reference).sequenceRuns.some(run => run.kind === "dna"
      && parts.some(part => [part, reverseComplement(part)].some(bases => run.value.toUpperCase().replace(/U/g, "T").includes(bases)))))) return "private-bases";
  return sharedTitle ? "shared-title" : undefined;
}

/** A caller's primer record is a withheld private note's
 * sequence when 20 nt of it, on either strand, lie in that note's DNA (a
 * circular one across its origin too) and in none that `shipped` (the
 * package's public notes) holds. */
export function primerHoldsWithheldPrivateDna(
  sequence: unknown,
  references: readonly NotebookExportPrivateReference[],
  shipped: () => readonly string[],
): boolean {
  const primer = typeof sequence === "string" ? sequence.toUpperCase().replace(/[^ACGTU]/g, "").replace(/U/g, "T") : "";
  if (primer.length < 20) return false;
  const runs = references.flatMap(reference => {
    if (!reference.privateText || isAgentLedgerPath(reference.path, "ledger")) return [];
    // Read once per evidence: a library's every row asks.
    const evidence = privateReferenceEvidence(reference);
    let dna = privateDnaRuns.get(evidence);
    if (!dna) privateDnaRuns.set(evidence, dna = evidence.sequenceRuns.flatMap(run => run.kind === "dna" ? [run.value.toUpperCase().replace(/U/g, "T")] : []));
    return [...dna, ...privateOriginWindows(reference, reference.privateText)];
  });
  for (let at = 0; runs.length && at + 20 <= primer.length; at++) {
    const strands = [primer.slice(at, at + 20), reverseComplement(primer.slice(at, at + 20))];
    if (runs.some(run => strands.some(bases => run.includes(bases))) && !shipped().some(dna => strands.some(bases => dna.includes(bases)))) return true;
  }
  return false;
}

const privateDnaRuns = new WeakMap<object, string[]>();

/** The 38 bases across the origin of each circular sequence a private note
 * holds, read once per note: a library can hold hundreds of primers. */
const originWindows = new WeakMap<NotebookExportPrivateReference, { text: string; windows: string[] }>();
function privateOriginWindows(reference: NotebookExportPrivateReference, text: string): string[] {
  const cached = originWindows.get(reference);
  if (cached?.text === text) return cached.windows;
  const windows = sequenceMolecules(text).flatMap(({ sequence, topology }) => topology === "circular" ? [sequence.slice(-19) + sequence.slice(0, 19)] : []);
  originWindows.set(reference, { text, windows });
  return windows;
}

/** The DNA a note's own sequences hold; a circular one across its origin too. */
export function notebookExportNoteDna(content: string): string[] {
  return sequenceMolecules(content).map(({ sequence, topology }) => topology === "circular" ? sequence + sequence.slice(0, 19) : sequence);
}

/** Whether `text` holds bases, or their translation, that a note made from
 * `reference`'s private note withholds. */
export function holdsWithheldPrivateBases(text: string, reference: NotebookExportPrivateReference): boolean {
  if (!reference.privateText) return false;
  const evidence = withheldSequenceEvidence(privateReferenceEvidence(reference));
  return !privateBiologicalSequenceMatches(text, evidence.dnaKmers, evidence.proteinKmers).next().done;
}

/** The Left out line for primers a public package leaves out. */
export function privatePrimersLeftOut(count: number, kind: "private-note" | "private-bases" | "shared-title" | "private-dna" = "private-note"): string {
  const one = count === 1;
  const why = kind === "shared-title" ? `${one ? "whose template's title" : "whose templates' titles"} also ${one ? "names" : "name"} a private note`
    : kind === "private-dna" ? `that ${one ? "holds" : "hold"} bases from a private note`
    : `designed on ${kind === "private-bases" ? "bases from " : ""}a private note`;
  return `Left out: ${count} primer${one ? "" : "s"} ${why} (${one ? "its sequence is" : "their sequences are"} withheld).`;
}

/** A block-scalar `sequence:` field: its indent, then its lines of bases. */
const SEQUENCE_FIELDS = /^([ \t]*)sequence:[ \t]*[|>][^\n]*\n((?:\1[ \t]+\S[^\n]*(?:\n|$)|[ \t]*\n)*)/gm;

export function projectPublicNotebookExportNote(
  input: PublicNotebookExportProjectionInput,
): PublicNotebookExportProjection {
  const source = authoritativeText(input, input.sourcePath);
  // Count only the bases Share turned to N, never a gap the note already had.
  const ns = (text = "") => [...text.matchAll(SEQUENCE_FIELDS)].reduce((sum, field) => sum + (field[2].match(/n/gi)?.length ?? 0), 0);
  const counted = (projection: PublicNotebookExportProjection) => {
    const maskedBases = source ? ns(projection.content) - ns(source) : 0;
    return maskedBases > 0 ? { ...projection, maskedBases } : projection;
  };
  const { shippedDna } = input;
  const rows = source && (/template(?:Path|Name)/.test(source) || shippedDna && /^primers:/m.test(source)) ? parseSourceFrontmatter(source).frontmatter?.primers : undefined;
  const list: unknown[] = Array.isArray(rows) ? rows : [];
  const rule = (row: unknown) => isRecord(row) ? primerDesignedOnPrivateNote(row, input.sourcePath, input.excludedPrivateReferences ?? [], input.resolveLinkpath) : undefined;
  // A listed row counts too, templated or not. A row that names a
  // private note in a form the rule does not read stays for the reference
  // check, which refuses it.
  const keys = shippedDna && list.length ? new Set((input.excludedPrivateReferences ?? []).flatMap(reference => [reference.path, basename(reference.path), reference.id, reference.title, ...reference.aliases ?? []].filter(Boolean).map(lineageKey))) : undefined;
  const namesPrivate = (row: Record<string, unknown>) => [row.templatePath, row.templateName, row.note].some(value => typeof value === "string" && keys?.has(lineageKey(value.replace(/^\[\[|\]\]$/g, "").split(/[|#]/)[0])));
  const kinds = list.map(row => rule(row) ?? (shippedDna && isRecord(row) && !namesPrivate(row) && primerHoldsWithheldPrivateDna(row.sequence, input.excludedPrivateReferences ?? [], shippedDna) ? "private-dna" as const : undefined));
  // A templatePath that settled a title a private note shares: the copy keeps the path only.
  const settled = list.map((row, index) => !kinds[index] && isRecord(row) && !!rule({ ...row, templatePath: undefined }));
  // A shared note's path whose file name a private note carries
  // as its title or alias, and that the copy would withhold, leaves with the
  // line instead of reading "withheld".
  const references = input.excludedPrivateReferences ?? [];
  // Built on first use: most notes have no primer template path.
  let names: Map<string, string> | undefined;
  const shared = list.map((row, index) => {
    const path = !kinds[index] && isRecord(row) && typeof row.templatePath === "string" ? row.templatePath : "";
    names ??= path ? new Map(references.flatMap(reference => reference.privateText && !isAgentLedgerPath(reference.path, "ledger")
      ? [reference.title, ...reference.aliases ?? []] : []).filter((name): name is string => !!name?.trim()).map(name => [lineageKey(name), name.trim()])) : undefined;
    const name = path ? names?.get(lineageKey(basename(path))) : undefined;
    return name && findPrivateTextMatches(path, privateTextMatcher(references), "all", false, input.sourcePath, false).length ? name : undefined;
  });
  if (!source || !kinds.some(Boolean) && !settled.some(Boolean) && !shared.some(Boolean)) return counted(projectPublicNotebookExportNoteCopy(input));
  const content = mutateSourceFrontmatter(source, (frontmatter) => {
    frontmatter.primers = list.flatMap((row, index) => kinds[index] ? [] : shared[index] ? [(({ templatePath: _path, templateName: _name, ...rest }) => rest)(row as Record<string, unknown>)]
      : settled[index] ? [(({ templateName: _name, ...rest }) => rest)(row as Record<string, unknown>)] : [row]);
  });
  return counted({
    ...projectPublicNotebookExportNoteCopy({ ...input, content, bytes: undefined, frontmatterSnapshot: undefined }),
    redacted: true,
    primersWithheld: { onPrivate: kinds.filter(kind => kind === "private-note").length, onBases: kinds.filter(kind => kind === "private-bases").length,
      onSharedTitle: kinds.filter(kind => kind === "shared-title").length, onDna: kinds.filter(kind => kind === "private-dna").length, sharedPaths: shared.filter((name): name is string => !!name) },
  });
}

function projectPublicNotebookExportNoteCopy(
  input: PublicNotebookExportProjectionInput,
): PublicNotebookExportProjection {
  const projection = projectPublicNotebookExportNoteInternal(input);
  if (projection.content === undefined) return projection;
  const original = authoritativeText(input, input.sourcePath);
  const content = preservePublicPlasmidFlanks(original, stripMarkdownComments(redactCredentialUrls(projection.content)), input);
  const cleaned = content === projection.content ? projection : {
    ...projection, content, bytes: new TextEncoder().encode(content), redacted: true,
  };
  if (!original?.includes("molbio-digest-fragment")) return cleaned;
  const value = readCloningNoteMetadata(original, undefined)["molbio-digest-fragment"];
  if (value === undefined) return cleaned;
  try {
    const { record } = readSavedDigestFragment(value, readPlasmidSequenceContext(content));
    const path = input.resolvePublicDigestSourcePath?.(record.source.path, input.sourcePath);
    if (!path || portableSourcePathReason(path)) throw new Error("Source not public");
    const portable = portableSavedDigestFragmentRecord(record, path);
    // Hidden evidence did not appear in the prose review. Never copy a private
    // string or arbitrary metadata field back into the sanitized public note.
    const safe = (item: unknown, depth = 0): boolean => depth <= 32 && (typeof item === "string"
      ? projectNotebookExportPrivacyText(item, input.sourcePath, "digest", input.excludedPrivateReferences ?? []) === item
        && redactCredentialUrls(item) === item
      : !item || typeof item !== "object" || Object.values(item).every(child => safe(child, depth + 1)));
    if (!safe(portable)) throw new Error("Private end evidence");
    const shared = writeCloningNoteMetadata(content, { "molbio-digest-fragment": portable });
    return { ...cleaned, content: shared, bytes: new TextEncoder().encode(shared), redacted: shared !== original };
  } catch {
    return { ...cleaned, digestEndsWithheld: true };
  }
}

/** A complete private input owns its bases, not the public reference bases
 * beside it that whole-token text redaction also replaced. Keep the generic
 * text rule; only structured plasmid copies have the coordinates to narrow it. */
function preservePublicPlasmidFlanks(original: string | undefined, content: string, input: PublicNotebookExportProjectionInput): string {
  if (!original || original === content) return content;
  const references = input.excludedPrivateReferences ?? [];
  const matcher = privateTextMatcher(references);
  const publicDna = matcher.publicSequenceWhitelist?.referenceEvidence?.publicDna ?? [];
  if (!publicDna.length) return content;
  try {
    const before = locatePlasmidBlock(original), after = locatePlasmidBlock(content);
    const molecule = sequenceMolecules(original).find(item => before.bodyStart <= item.start && item.end <= before.bodyEnd);
    const copy = sequenceMolecules(content).find(item => after.bodyStart <= item.start && item.end <= after.bodyEnd);
    if (!molecule || !copy || molecule.sequence.length !== copy.sequence.length || molecule.sequence === copy.sequence) return content;
    const owned: Array<{ start: number; end: number }> = [];
    for (const reference of references) {
      const ancestor = reference.withheldFrom?.some(path => path.toLocaleLowerCase("en-US") === input.sourcePath.toLocaleLowerCase("en-US"));
      const evidence = privateReferenceEvidence(reference);
      const inputs = evidence.molecules;
      // An unstructured private ancestor still owns all of its DNA. Never
      // infer a narrower ownership span from its alignment rows or prose.
      if (ancestor && !inputs.length && evidence.sequenceRuns.some(run => run.kind === "dna")) return content;
      for (const item of inputs) {
        if (!item.sequence) return content;
        let found = false;
        for (const strand of new Set([item.sequence, reverseComplement(item.sequence)])) {
          // Also retain ownership after the same bounded end substitution:
          // every remaining base of the complete input must still match.
          for (const [prefix, suffix] of [[0, 0], [PRIVATE_DNA_WIDTH, 0], [0, PRIVATE_DNA_WIDTH]]) {
            if ((prefix || suffix) && strand.length < 2 * PRIVATE_DNA_WIDTH) continue;
            const anchor = strand.slice(prefix, strand.length - suffix);
            for (let at = molecule.sequence.indexOf(anchor); at >= 0; at = molecule.sequence.indexOf(anchor, at + 1)) {
              const start = at - prefix;
              if (start < 0 || start + strand.length > molecule.sequence.length) continue;
              let changes = 0;
              for (let index = 0; index < prefix + suffix; index++) {
                const base = prefix ? index : strand.length - suffix + index;
                if (molecule.sequence[start + base] !== strand[base]) changes++;
              }
              if (changes !== (prefix || suffix ? 1 : 0)) continue;
              owned.push({ start, end: start + strand.length }); found = true;
            }
          }
        }
        if (ancestor && !found) return content;
      }
    }
    if (!owned.length) return content;
    const publicSpans = [...exactPublicDnaSpans(molecule.sequence, publicDna)];
    const raw = original.slice(molecule.start, molecule.end).match(/[ACGTURYSWKMBDHVN]/gi) ?? [];
    const offsets = [...content.slice(copy.start, copy.end).matchAll(/[ACGTURYSWKMBDHVN]/gi)].map(match => copy.start + match.index);
    if (raw.length !== offsets.length) return content;
    const chars = content.split("");
    let changed = false;
    for (let at = 0; at < offsets.length; at++) {
      if (chars[offsets[at]].toUpperCase() !== "N" || raw[at].toUpperCase() === "N"
        || owned.some(span => span.start <= at && at < span.end)
        || !publicSpans.some(span => span.start <= at && at < span.end)) continue;
      chars[offsets[at]] = raw[at]; changed = true;
    }
    if (!changed) return content;
    const candidate = chars.join("");
    // No existing private match, identity, junction or ancestry rule may be
    // bypassed by restoring a reference flank.
    return findPrivateTextMatches(candidate, matcher, "all", true, input.sourcePath).length ? content : candidate;
  } catch {
    return content;
  }
}

function projectPublicNotebookExportNoteInternal(
  input: PublicNotebookExportProjectionInput,
): PublicNotebookExportProjection {
  const sourcePath = cleanDisplayPath(input.sourcePath);
  const blockedTarget = input.blockedReferenceTargets?.find((target) => target.trim().length > 0);
  if (blockedTarget) throw privateReferenceError(sourcePath, blockedTarget);

  const privateReferences = input.excludedPrivateReferences ?? [];
  for (const text of input.referenceTexts ?? []) {
    for (const target of markdownReferenceTargetsOutsideFences(text)) {
      if (matchesPrivateReference(target, privateReferences, sourcePath, input.resolveLinkpath)) {
        throw privateReferenceError(sourcePath, target);
      }
    }
    assertNativeHistoricalSourcesPublic(text, sourcePath, privateReferences, 0, input.resolveLinkpath);
  }
  for (const reference of input.structuredReferences ?? []) {
    assertStructuredValuePublic(reference, sourcePath, privateReferences, 0, "", input.resolveLinkpath);
  }
  const originalSource = authoritativeText(input, sourcePath);
  if (originalSource == null) return { content: input.content, bytes: copyBytes(input.bytes), redacted: false };
  const archiveProjection = projectGenBankArchives(originalSource);
  const source = archiveProjection.text;

  for (const text of [source]) {
    for (const target of markdownReferenceTargetsOutsideFences(text)) {
      if (matchesPrivateReference(target, privateReferences, sourcePath, input.resolveLinkpath)) {
        throw privateReferenceError(sourcePath, target);
      }
    }
  }
  assertNativeHistoricalSourcesPublic(source, sourcePath, privateReferences, 0, input.resolveLinkpath);
  assertStructuredReportArtifactsPublic(source, sourcePath, privateReferences, input.resolveLinkpath);
  assertCloningProvenancePublic(source, sourcePath, privateReferences, input.resolveLinkpath);
  const cachedFrontmatter = input.frontmatterSnapshot
    && input.frontmatterSnapshot.revision === computeVaultRevision(source)
    ? input.frontmatterSnapshot
    : undefined;
  const captured = cachedFrontmatter
    ? { present: cachedFrontmatter.present, frontmatter: cachedFrontmatter.frontmatter }
    : parseSourceFrontmatter(source);
  assertReviewedSourceEvidencePublic(source, sourcePath, privateReferences, input.resolveLinkpath, captured);
  if (captured.present && !captured.frontmatter) {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: ${sourcePath} has malformed YAML frontmatter, so private artifact metadata cannot be reviewed safely. Repair the note and refresh the export.`,
    );
  }
  const frontmatterTarget = captured.frontmatter
    ? structuredPrivateReference(captured.frontmatter, privateReferences, sourcePath, input.resolveLinkpath, true)
    : undefined;
  if (frontmatterTarget) throw privateReferenceError(sourcePath, frontmatterTarget);
  let hasRestrictedArtifacts = false;
  try {
    hasRestrictedArtifacts = Boolean(captured.frontmatter
      && hasRestrictedArtifactEntries(captured.frontmatter, true, privateReferences, sourcePath, input.resolveLinkpath));
  } catch (error) {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: restricted artifact metadata in ${sourcePath} cannot be identified safely (${error instanceof Error ? error.message : String(error)}). Add a path, filename, name, label, or id and refresh the export.`,
    );
  }
  // Review the same visible copy that leaves the vault, after validating the
  // original native evidence. This keeps discarded comments out of review
  // fields and gives Pandoc stable coordinates for explicitly included text.
  const reviewSource = input.commentFreeReview
    ? stripMarkdownComments(stripCloningProvenanceBlocks(source))
    : source;
  if (!captured.frontmatter || !hasRestrictedArtifacts) {
    // Cloning provenance is removed from public copies below. Do not ask the
    // user to review text that can never appear in the package: recording a
    // decision for that discarded block would copy private text into the
    // manifest's privacy-review column.
    const generatedSource = input.generatedText ? stripCloningProvenanceBlocks(reviewSource) : reviewSource;
    const generatedProjection = input.generatedText
      ? projectGeneratedReportText(generatedSource, sourcePath, privateReferences, input.privacyDecisions ?? [], input.privacyFieldPath ?? "content")
      : {
          content: redactGeneratedMarkdownRegions(
            projectNotebookExportPrivacyText(reviewSource, sourcePath, input.privacyFieldPath ?? "content", privateReferences, input.privacyDecisions ?? [], "note-text", true),
            privateReferences,
          ),
          reviewOccurrences: [],
        };
    const content = stripCloningProvenanceBlocks(generatedProjection.content);
    return {
      content,
      bytes: content === originalSource ? copyBytes(input.bytes) ?? new TextEncoder().encode(source) : new TextEncoder().encode(content),
      redacted: content !== originalSource,
      ...(archiveProjection.needsReview ? { archiveNeedsReview: true } : {}),
      reviewOccurrences: generatedProjection.reviewOccurrences,
    };
  }

  let projected: string;
  let reviewOccurrences: NotebookExportPlainTextOccurrence[] = [];
  try {
    const generatedSource = input.generatedText ? stripCloningProvenanceBlocks(reviewSource) : reviewSource;
    const generatedProjection = input.generatedText
      ? projectGeneratedReportText(generatedSource, sourcePath, privateReferences, input.privacyDecisions ?? [], input.privacyFieldPath ?? "content")
      : {
          content: redactGeneratedMarkdownRegions(
            projectNotebookExportPrivacyText(reviewSource, sourcePath, input.privacyFieldPath ?? "content", privateReferences, input.privacyDecisions ?? [], "note-text", true),
            privateReferences,
          ),
          reviewOccurrences: [],
        };
    reviewOccurrences = generatedProjection.reviewOccurrences;
    projected = mutateSourceFrontmatter(generatedProjection.content, (frontmatter) => {
      for (const key of ["artifacts", "molbio-artifacts"] as const) {
        const value = frontmatter[key];
        if (Array.isArray(value)) {
          frontmatter[key] = value.filter((entry) => !isRestrictedArtifactEntry(entry, privateReferences, sourcePath, input.resolveLinkpath));
        } else if (isRestrictedArtifactEntry(value, privateReferences, sourcePath, input.resolveLinkpath)) {
          delete frontmatter[key];
        }
      }
    });
  } catch (error) {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: restricted artifact metadata in ${sourcePath} could not be removed safely (${error instanceof Error ? error.message : String(error)}). Repair the note and refresh the export.`,
    );
  }
  projected = stripCloningProvenanceBlocks(projected);
  return {
    content: projected,
    bytes: new TextEncoder().encode(projected),
    redacted: true,
    ...(archiveProjection.needsReview ? { archiveNeedsReview: true } : {}),
    reviewOccurrences,
  };
}

/** Apply the note privacy projection to a Markdown evidence file before it is
 * copied into a public or recipient-scoped package. */
export function projectPublicNotebookExportMarkdownArtifact(
  input: PublicNotebookExportProjectionInput,
): PublicNotebookExportProjection {
  const sourcePath = cleanDisplayPath(input.sourcePath);
  const source = authoritativeText(input, sourcePath);
  if (source == null) {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: Markdown artifact ${sourcePath} is missing complete source text, so it cannot be sanitized safely.`,
    );
  }
  // This function is reached through either a Markdown filename or a
  // text/markdown MIME declaration. Do not let a misleading non-Markdown
  // suffix (for example `.yaml`) bypass the private-note check performed for
  // ordinary `.md` attachments.
  const captured = parseSourceFrontmatter(source);
  if (hasInlinePrivateTagInMarkdown(source) || (captured.frontmatter && isResearchFrontmatterPrivate(captured.frontmatter))) {
    throw new NotebookExportPrivacyError(
      "private-historical-source",
      sourcePath,
      `Public export blocked: Markdown artifact ${sourcePath} is marked private. Review its artifact sensitivity or remove it from public scope.`,
      sourcePath,
    );
  }
  const projected = projectPublicNotebookExportNote({ ...input, content: source });
  assertPublicNotebookExportArtifact({
    sourcePath: input.sourcePath,
    content: projected.content,
    bytes: projected.bytes,
    excludedPrivateReferences: input.excludedPrivateReferences,
    deferPlainTextReview: true,
    resolveLinkpath: input.resolveLinkpath,
  });
  return projected;
}

/** Screen every kept payload without changing trace bytes, and join decoded
 * text before matching so sub-floor pieces cannot disclose a private sequence. */
export function findNotebookExportAbifPrivacyOccurrences(
  attestation: Extract<AbifArtifactAttestation, { ok: true }>,
  sourcePath: string,
  references: readonly NotebookExportPrivateReference[],
): NotebookExportPlainTextOccurrence[] {
  const occurrences = attestation.textFields.flatMap(field => findNotebookExportPlainTextOccurrences(
    field.text, sourcePath, references, "note-text", false, `artifact.${field.tagName}:${field.tagNumber}`,
  ).map(occurrence => field.tagName === "PBAS" ? { ...occurrence, biologicalSequence: true as const } : occurrence));
  occurrences.push(...findNotebookExportPlainTextOccurrences(
    attestation.textFields.map(field => field.text).join(""), sourcePath, references,
    "note-text", false, "artifact.joinedText",
  ));
  const matcher = privateTextMatcher(references);
  // Inspect the complete serialized byte view too, including adjacent numeric
  // payloads. Bytes have no Markdown syntax; fence-like bytes cannot hide DNA.
  const byteText = attestation.byteText.replace(/[`~]/g, "\0");
  const byteMatches = [privateBiologicalSequenceMatches(byteText, matcher.dnaKmers, new Set<string>())];
  const evidence = matcher.publicSequenceWhitelist?.referenceEvidence;
  if (evidence?.clippedDna?.size || evidence?.endDna?.size) {
    byteMatches.push(privateSequenceMatches(byteText, new Set<string>(), new Set<string>(), matcher.publicSequenceWhitelist));
  }
  for (const matches of byteMatches) for (const match of matches) {
    occurrences.push({ sourcePath, line: 1, matchedText: match.text, kind: "note-text",
      fieldPath: "artifact.bytes", biologicalSequence: true,
      ...explainPrivateMatch({ ...match, sequenceWitness: privateBiologicalSequenceMatchWitness(match), biologicalSequence: true }, references) });
  }
  return dedupePlainTextOccurrences(occurrences);
}

export const PRIVATE_TRACE_OMISSION = "the trace contains sequence or text from an excluded private note";

/** Find plain title, alias, file-name, or copied-content mentions for preview review. */
export function findNotebookExportPlainTextOccurrences(
  source: string,
  sourcePath: string,
  references: readonly NotebookExportPrivateReference[],
  kind: NotebookExportPlainTextOccurrence["kind"] = "note-text",
  excludePrivateContent = false,
  fieldPath = "content",
): NotebookExportPlainTextOccurrence[] {
  if (kind === "note-text") source = withholdGenBankArchives(source);
  const matcher = privateTextMatcher(references);
  if (matcher.terms.length === 0 && matcher.runs.size === 0 && matcher.dnaKmers.size === 0 && matcher.proteinKmers.size === 0 && !hasPrivateSequenceEvidence(matcher)) return [];
  const occurrences: NotebookExportPlainTextOccurrence[] = [];
  const scannedSource = kind === "note-text" && !excludePrivateContent
    ? redactGeneratedMarkdownRegions(source, references)
    : source;
  const normalizedSource = scannedSource.replace(/\r\n?/g, "\n");
  const lineStarts = [0];
  for (let index = 0; index < normalizedSource.length; index += 1) {
    if (normalizedSource[index] === "\n") lineStarts.push(index + 1);
  }
  const matches = findPrivateTextMatches(normalizedSource, matcher, excludePrivateContent ? "identity" : "all", true, sourcePath);
  for (const match of matches) {
    // A rule, not a choice: these bases are always withheld.
    if (match.withheld && !match.listed) continue;
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (lineStarts[middle] <= match.start) low = middle;
      else high = middle;
    }
    occurrences.push({
      sourcePath,
      line: low + 1,
      matchedText: match.text,
      kind,
      fieldPath,
      startColumn: match.start - lineStarts[low],
      endColumn: match.end - lineStarts[low],
      ...explainPrivateMatch(match, references),
      ...(match.biologicalSequence ? { biologicalSequence: true as const } : {}),
      ...(match.withheld ? { withheld: true as const } : {}),
    });
  }
  return dedupePlainTextOccurrences(occurrences);
}

export function explainPrivateMatch(
  match: { text: string; biologicalSequence?: true; sequence?: string; sequenceWitness?: string; reference?: NotebookExportPrivateReference },
  references: readonly NotebookExportPrivateReference[],
): Pick<NotebookExportPlainTextOccurrence, "privateReferencePath" | "privateReferenceTitle" | "matchReason"> {
  const text = decodedPrivacyText(match.text).text;
  const value = text.normalize("NFC").toLocaleLowerCase("en-US");
  const copied = (candidate: NotebookExportPrivateReference) => {
    const evidence = privateReferenceEvidence(candidate);
    return evidence.identities.includes(value) || evidence.normalizedText.includes(normalizePrivateProse(value))
      || privateRunRanges(normalizePrivateProse(text.normalize("NFC")), evidence.runs).length > 0;
  };
  // Prefer this displayed fragment: a whole-run witness can contain a
  // distant insert that did not cause this line's match.
  const sequenceReference = (sequence: string) => references.find((candidate) => {
    const evidence = privateReferenceEvidence(candidate);
    return sequenceHasIndexedKmer(sequence.replace(/U/g, "T"), evidence.dnaKmers, PRIVATE_DNA_WIDTH)
      || sequenceHasIndexedKmer(sequence, evidence.proteinKmers, 12);
  });
  const witness = match.sequenceWitness ?? match.sequence;
  const reverseWitness = witness && /^[ACGTURYKMSWBDHVN]+$/.test(witness) ? reverseComplement(witness) : undefined;
  const witnessReference = match.biologicalSequence && witness ? references.find(candidate => privateReferenceEvidence(candidate).sequenceRuns.some(run => run.value.includes(witness)
    || run.kind === "dna" && reverseWitness && run.value.includes(reverseWitness))) : undefined;
  const reference = match.reference ?? (match.biologicalSequence ? witnessReference
    ?? sequenceReference(value.toUpperCase().replace(/[\s\d]/g, ""))
    ?? (witness ? sequenceReference(witness) : undefined) : undefined) ?? references.find(copied)
    ?? (match.biologicalSequence ? undefined : references.find(candidate => privateReferenceEvidence(candidate).identities.some(identity => identity.length >= 3 && value.includes(identity))));
  if (!reference) {
    // Use the guard's YAML reader for emitted scalars, including \x and \U.
    // Decode only for attribution; its match, ranges and decision stay intact.
    // Best effort and bounded: a hostile payload (a huge or deeply nested
    // sequence) must never replace the guard's own decision with a thrown error.
    try {
      const document = parseDocument(text, { logLevel: "silent" });
      const nodes: unknown[] = document.errors.length ? [] : [document.contents];
      for (let at = 0; at < nodes.length && at < 20000; at++) {
        const node = nodes[at];
        if (isMap(node)) for (const pair of node.items) nodes.push(pair.key, pair.value);
        else if (isSeq(node)) for (const item of node.items) nodes.push(item);
        else if (isScalar(node) && typeof node.value === "string" && node.value !== text) {
          const explanation = explainPrivateMatch({ ...match, text: node.value }, references);
          if (explanation.privateReferencePath) return explanation;
        }
      }
    } catch { /* fall through to the unattributed reason */ }
    return { matchReason: match.biologicalSequence ? "overlaps sequence from an excluded private source" : "matches excluded private source material" };
  }
  const identities = (isAgentLedgerPath(reference.path, "ledger") ? []
    : [reference.id, reference.path, reference.title, basename(reference.path), stripMarkdownExtension(basename(reference.path)), ...(reference.aliases ?? [])])
    .filter((item): item is string => Boolean(item))
    .map((item) => item.normalize("NFC").trim().toLocaleLowerCase("en-US"));
  const matchReason = match.biologicalSequence
    ? "matches a DNA or protein sequence in this private reference"
    : identities.includes(value)
      ? "matches this private reference's name or alias"
      : "matches text copied from this private reference";
  return {
    privateReferencePath: reference.path,
    privateReferenceTitle: reference.title ?? stripMarkdownExtension(basename(reference.path)),
    matchReason,
  };
}

function sequenceHasIndexedKmer(candidate: string, index: ReadonlySet<string>, width: number): boolean {
  if (index.has(candidate)) return true;
  for (let offset = 0; offset + width <= candidate.length; offset += 1) {
    if (index.has(candidate.slice(offset, offset + width))) return true;
  }
  return false;
}

/**
 * A public record's name without the private names inside it, for package
 * copies and exports: "GFP coding fragment in pET-28a(+)" with that fragment
 * private becomes "pET-28a(+) construct". Undefined when nothing is private.
 */
export function neutralNotebookExportName(
  name: string,
  references: readonly NotebookExportPrivateReference[],
): string | undefined {
  const matches = findPrivateTextMatches(name, privateTextMatcher(references), "all", false, "", false);
  if (!matches.length) return undefined;
  // Drop each private name with the joining words beside it ("in", "+", "and").
  const join = String.raw`(?:[\s,;:/&+-]|\b(?:in|into|with|and|from|of)\b)*`;
  const rest = matches.reduceRight((text, match) => `${text.slice(0, match.start)}\0${text.slice(match.end)}`, name)
    .replace(new RegExp(`${join}\0${join}`, "giu"), " ").trim();
  return rest ? `${rest} construct` : "Construct";
}

/** Redact MolBio-generated narrative values in package copies. */
export function redactNotebookExportGeneratedText(
  value: string,
  references: readonly NotebookExportPrivateReference[],
): string {
  return redactGeneratedText(value, references);
}

/** Fail closed if private prose survives in any exact emitted package payload. */
export function assertNotebookExportProjectedPayloadsPublic(
  payloads: readonly { sourcePath: string; content?: string; bytes?: ArrayBuffer | Uint8Array }[],
  references: readonly NotebookExportPrivateReference[],
  acceptedDecisions: readonly NotebookExportPrivacyDecision[] = [],
): void {
  for (const payload of payloads) {
    const content = payload.bytes == null ? payload.content : new TextDecoder().decode(asBytes(payload.bytes));
    if (content != null && hasPublicFragmentEvidence(content)) throw new NotebookExportPrivacyError(
      "unsafe-public-projection", cleanDisplayPath(payload.sourcePath),
      `Public export blocked: ${cleanDisplayPath(payload.sourcePath)} still contains internal fragment evidence. Refresh the export.`,
    );
  }
  const matcher = privateTextMatcher(references);
  if (matcher.privateContentTerms.size === 0 && matcher.runs.size === 0 && matcher.dnaKmers.size === 0 && matcher.proteinKmers.size === 0 && !hasPrivateSequenceEvidence(matcher)) return;
  const accepted = acceptedDecisions.filter((decision) => decision.decision !== "withhold");
  for (const payload of payloads) {
    let content = payload.content;
    if (payload.bytes != null) {
      content = new TextDecoder().decode(asBytes(payload.bytes));
    }
    if (content == null) continue;
    // Approvals own exact emitted ranges. Carry their decoded text/count into
    // whole-payload readings; an extracted JSON value has no such source map.
    const approved = new Map<string, number>();
    const key = (text: string): string => decodedPrivacyText(text).text.normalize("NFC").toLowerCase();
    if (accepted.length) for (const match of findPrivateTextMatches(content, matcher, "private-content", true, payload.sourcePath)) {
      if (!isAcceptedPayloadMatch(match, content, payload.sourcePath, accepted)) continue;
      const text = key(match.text);
      approved.set(text, (approved.get(text) ?? 0) + 1);
    }
    let blocked: ReturnType<typeof findPrivateTextMatches>[number] | undefined;
    for (const candidate of decodedExportPayloadText(content, true)) {
      const allowance = candidate.whole ? new Map(approved) : new Map<string, number>();
      const match = findPrivateTextMatches(candidate.text, matcher, "private-content", true, payload.sourcePath).find(occurrence => {
        const text = key(occurrence.text), count = allowance.get(text) ?? 0;
        if (!count) return true;
        allowance.set(text, count - 1);
        return false;
      });
      if (!match) continue;
      blocked = match;
      break;
    }
    if (blocked) {
      const sourcePath = cleanDisplayPath(payload.sourcePath);
      const privatePath = explainPrivateMatch(blocked, references).privateReferencePath;
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath,
        `Public export blocked: projected package member ${sourcePath} still contains private source text${privatePath ? ` from ${cleanDisplayPath(privatePath)}` : ""} after decoding its emitted representations. Rename the public note, rename the private row, or remove the link, then refresh.`,
      );
    }
  }
}

export function notebookExportPrivacyDecisionKey(
  occurrence: Pick<NotebookExportPlainTextOccurrence, "sourcePath" | "line" | "matchedText" | "kind" | "fieldPath" | "startColumn" | "endColumn">,
): string {
  return `${occurrence.sourcePath.trim().replace(/\\/g, "/").toLocaleLowerCase("en-US")}\0${occurrence.fieldPath ?? ""}\0${occurrence.line}\0${occurrence.startColumn ?? ""}\0${occurrence.endColumn ?? ""}\0${occurrence.kind}\0${occurrence.matchedText.normalize("NFC").toLocaleLowerCase("en-US")}`;
}

/** Apply explicit choices to exact matches. Unanswered matches are withheld in preview bytes. */
export function projectNotebookExportPrivacyText(
  source: string,
  sourcePath: string,
  fieldPath: string,
  references: readonly NotebookExportPrivateReference[],
  decisions: readonly NotebookExportPrivacyDecision[] = [],
  kind: NotebookExportPlainTextOccurrence["kind"] = "note-text",
  readableWithholding = false,
): string {
  source = withholdGenBankArchives(source);
  const normalized = source.replace(/\r\n?/g, "\n");
  const matcher = privateTextMatcher(references);
  const matches = findPrivateTextMatches(normalized, matcher, "all", true, sourcePath);
  if (matches.length === 0) return source;
  const starts = [0];
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] === "\n") starts.push(index + 1);
  }
  const originalLineStarts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n" || (source[index] === "\r" && source[index + 1] !== "\n")) originalLineStarts.push(index + 1);
  }
  const prose = readableWithholding ? maskLiteralText(source).replace(/^\uFEFF?---[^\n]*\n[\s\S]*?\n---[^\n]*(?:\n|$)/, (match: string) => match.replace(/[^\r\n]/g, " ")) : "";
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  let inlineSequence: { end: number; sequence: string } | undefined;
  let fields: number[][] | undefined;
  for (const match of matches) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle] <= match.start) low = middle;
      else high = middle;
    }
    const occurrence: NotebookExportPlainTextOccurrence = {
      sourcePath,
      line: low + 1,
      matchedText: match.text,
      kind,
      fieldPath,
      startColumn: match.start - starts[low],
      endColumn: match.end - starts[low],
    };
    const decision = decisions.find((candidate) => notebookExportPrivacyDecisionKey(candidate) === notebookExportPrivacyDecisionKey(occurrence));
    if (!match.withheld && (decision?.decision === "include-public-sequence" || decision?.decision === "include-mentioned-text")) continue;
    const originalLineStart = originalLineStarts[low] ?? source.length;
    let endLine = low;
    while (endLine + 1 < starts.length && starts[endLine + 1] <= match.end) endLine++;
    let start = originalLineStart + occurrence.startColumn!;
    let end = (originalLineStarts[endLine] ?? source.length) + match.end - starts[endLine];
    // Keep a closing quote or bracket whose opener precedes the match, so a
    // withheld front-matter value or diagram label keeps its syntax.
    for (const closers: Record<string, string> = { '"': '"', "'": "'", ")": "(", "]": "[", "}": "{" }; match.replacement === undefined && end - 1 > start;) {
      const last = source[end - 1], opener = closers[last], span = source.slice(start, end);
      const count = (char: string) => span.split(char).length - 1;
      if (!opener || (opener === last ? count(last) % 2 === 0 : count(opener) >= count(last))) break;
      end--;
    }
    let text = match.replacement ?? "withheld";
    // Format only inline prose, never YAML, code, tables or link syntax. Keep
    // the privacy match and its decision coordinates unchanged; formatting
    // happens solely in the generated copy after the choice was resolved.
    const prefix = source.slice(originalLineStart, start);
    // DNA withheld from a sequence: field reads as N of the same length, so
    // the copy keeps its coordinates and still opens.
    const bases = match.biologicalSequence && match.replacement === undefined && /^[ \t]*[A-Za-z]*$/.test(prefix)
      && /^[ACGTURYKMSWBDHVN\s]+$/i.test(source.slice(start, end))
      && (fields ??= [...source.matchAll(SEQUENCE_FIELDS)]
        .map(field => [field.index + field[0].length - field[2].length, field.index + field[0].length])).some(([from, to]) => from <= start && end <= to);
    if (bases) text = source.slice(start, end).replace(/\S/g, "N");
    // Wrapped pieces of one biological match keep the first piece's prose style.
    const continuedSequence = inlineSequence !== undefined && match.biologicalSequence
      && match.sequence === inlineSequence.sequence
      && /^[ \t\u200b\u00ad\u2010-\u2015-]*(?:\r\n?|\n)[ \t]*$/u.test(source.slice(inlineSequence.end, start));
    const inlineProse = !bases && match.replacement === undefined && readableWithholding && prose.slice(start, end).trim()
      && (/\p{L}/u.test(prefix) || continuedSequence) && !/[`|<>[\]{}]/u.test(prefix)
      && !/["'(][ \t]*$/u.test(prefix)
      && !/(?:^|[^\\])(?:\\\\)*\\$/u.test(prefix)
      && !/[a-z][a-z\d+.-]*:\/\/\S*$/iu.test(prefix)
      && !/[\r\n]/u.test(source.slice(start, end));
    if (inlineProse) {
      const ending = source.slice(start, end).match(/[.!?\u3002\uff01\uff1f]+$/u)?.[0] ?? "";
      text = `\\[withheld\\]${ending}`;
      // A colon introducing withheld prose is redundant beside the marker.
      const colon = prefix.match(/:[ \t]*$/u);
      if (colon) { start -= colon[0].length; text = ` ${text}`; }
    }
    inlineSequence = inlineProse && match.biologicalSequence && match.sequence
      ? { end, sequence: match.sequence } : undefined;
    replacements.push({ start, end, text });
  }
  let output = source;
  for (const replacement of replacements.reverse()) {
    output = output.slice(0, replacement.start) + replacement.text + output.slice(replacement.end);
  }
  return output;
}

/** Blanks the text where Pandoc prints a backslash as itself: fenced and
 * indented code, and dollar math, so a run there takes the plain marker. */
function maskLiteralText(source: string): string {
  const masked = maskFencedCode(source);
  const ranges = indentedCodeRanges(source).map(({ start, end }: { start: number; end: number }) => [start, end]);
  // Pandoc's dollar math: "$$...$$", or "$" before and after a non-space,
  // the closing one not before a digit.
  for (const math of masked.matchAll(/(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?=[^\s$])[^$\r\n]*?[^\s$\\]\$(?!\d)/g)) ranges.push([math.index, math.index + math[0].length]);
  let output = "", at = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    output += masked.slice(at, from) + masked.slice(from, end).replace(/[^\r\n]/g, " ");
    at = end;
  }
  return output + masked.slice(at);
}

function isAcceptedPayloadMatch(
  match: { start: number; text: string },
  payload: string,
  sourcePath: string,
  accepted: readonly NotebookExportPrivacyDecision[],
): boolean {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < match.start; index += 1) {
    if (payload[index] === "\r") {
      if (payload[index + 1] === "\n") index++;
    } else if (payload[index] !== "\n") continue;
    line += 1;
    lineStart = index + 1;
  }
  const sourceKey = sourcePath.trim().replace(/\\/g, "/").toLocaleLowerCase("en-US");
  return accepted.some((decision) => decision.kind === "note-text"
    && decision.decision !== "withhold"
    && decision.sourcePath.trim().replace(/\\/g, "/").toLocaleLowerCase("en-US") === sourceKey
    && decision.line === line
    && decision.startColumn === match.start - lineStart
    && decision.matchedText.replace(/\r\n?/g, "\n").normalize("NFC").toLocaleLowerCase("en-US") === match.text.replace(/\r\n?/g, "\n").normalize("NFC").toLocaleLowerCase("en-US"));
}

interface PrivateTextMatcher {
  publicSequenceWhitelist?: NotebookExportPublicSequenceWhitelist;
  privateDestinations: Set<string>;
  publishedNotes?: PublishedNoteContext;
  terms: string[];
  termReferences: NotebookExportPrivateReference[];
  /** Terms copied from a private source body, unlike ambiguous identities. */
  privateContentTerms: Set<string>;
  nodes: Array<{ next: Map<string, number>; failure: number; output: number[] }>;
  /** DNA uses the shared floor plus exact known shorter primers; protein uses 12-mers. */
  dnaKmers: Set<string>;
  proteinKmers: Set<string>;
  /** Private link label/destination pairs; a shared note may repeat such a link. */
  referenceLinks: Set<string>;
  /** Six-word runs of private prose; a copy of any run is private. */
  runs: Set<string>;
  /** Unfiltered sequence evidence by lower-case note or file path. */
  withheld: Map<string, WithheldSequenceEvidence[]>;
}

function hasPrivateSequenceEvidence(matcher: PrivateTextMatcher): boolean {
  const evidence = matcher.publicSequenceWhitelist?.referenceEvidence;
  return Boolean(evidence && (evidence.molecules.length || evidence.endDna?.size || evidence.clippedDna?.size));
}

type WithheldSequenceEvidence = Pick<PrivateReferenceEvidence, "dnaKmers" | "proteinKmers"> & {
  endWhitelist: NotebookExportPublicSequenceWhitelist;
};
const withheldEvidenceCache = new WeakMap<PrivateReferenceEvidence, WithheldSequenceEvidence>();

/** A protein translated from a withheld sequence is that
 * sequence too, so add the 12-mers of all six reading frames. */
function withheldSequenceEvidence(evidence: PrivateReferenceEvidence): WithheldSequenceEvidence {
  let withheld = withheldEvidenceCache.get(evidence);
  if (withheld) return withheld;
  const proteinKmers = new Set(evidence.proteinKmers);
  for (const run of evidence.sequenceRuns) if (run.kind === "dna") {
    const dna = run.value.toUpperCase().replace(/U/g, "T");
    for (const strand of [dna, reverseComplement(dna)]) for (const frame of [0, 1, 2] as const) {
      for (const kmer of biologicalSequenceKmers(translate(strand, { frame }), "protein")) proteinKmers.add(kmer);
    }
  }
  // A recorded private ancestor withholds public catalogue bases too,
  // including a short end left beside a substitution.
  withheld = { dnaKmers: evidence.dnaKmers, proteinKmers,
    endWhitelist: buildNotebookExportPublicSequenceWhitelist([], [], [evidence.source]) };
  withheldEvidenceCache.set(evidence, withheld);
  return withheld;
}

interface PrivateReferenceEvidence {
  source: string;
  identityKey: string;
  identities: string[];
  normalizedText: string;
  sequenceRuns: ReturnType<typeof privateBiologicalSequenceRuns>;
  molecules: ReturnType<typeof sequenceMolecules>;
  dnaKmers: Set<string>;
  proteinKmers: Set<string>;
  identifiers: string[];
  headings: string[];
  spans: string[];
  runs: Set<string>;
  referenceLinks: Set<string>;
}

// Weak ownership prevents old private notes from being retained after a scan.
// Exact captured text is the revision witness: editing the same reference object
// invalidates both evidence and its matcher, without hashing it for every hit.
const privateEvidenceCache = new WeakMap<NotebookExportPrivateReference, PrivateReferenceEvidence>();
function privateReferenceEvidence(reference: NotebookExportPrivateReference): PrivateReferenceEvidence {
  const source = isAgentLedgerPath(reference.path, "ledger") ? "" : reference.privateText ?? "";
  const identities = (isAgentLedgerPath(reference.path, "ledger") ? []
    : [reference.id, reference.path, reference.title, basename(reference.path), stripMarkdownExtension(basename(reference.path)), ...(reference.aliases ?? [])])
    .filter((value): value is string => Boolean(value)).map(value => value.normalize("NFC").trim().toLocaleLowerCase("en-US"));
  const identityKey = JSON.stringify([identities, Boolean(reference.publicSequenceWhitelist?.referenceEvidence?.references.length)]);
  const cached = privateEvidenceCache.get(reference);
  if (cached?.source === source && cached.identityKey === identityKey) return cached;
  const archiveEvidence = readGenBankArchiveEvidence(source);
  if (archiveEvidence.needsReview) throw new NotebookExportPrivacyError(
    "unsafe-public-projection", reference.path, privateGenBankArchiveReviewReason(reference.path), reference.path,
  );
  const dnaKmers = new Set<string>(), proteinKmers = new Set<string>();
  const frontmatter = parseSourceFrontmatter(source).frontmatter;
  const sequenceRuns = privateBiologicalSequenceRuns(source, archiveEvidence, frontmatter);
  for (const run of sequenceRuns) {
    const index = run.kind === "dna" ? dnaKmers : proteinKmers;
    for (const kmer of biologicalSequenceKmers(run.value, run.kind)) index.add(kmer);
  }
  const proseSource = reference.publicSequenceWhitelist ? publicReferenceProseSource(source, reference.publicSequenceWhitelist).replace(/^[ \t]*- \{[^\n]*\}[ \t]*$/gm, line => {
    if (!line.includes("mbf_sample_puc19_") || /[&*!]/.test(line)) return line;
    try {
      const doc = parseDocument(yamlParseSource(line));
      if (doc.errors.length || doc.warnings.length) return line;
      const rows: unknown = doc.toJS();
      const entries: Readonly<Record<number, unknown>> | undefined = Array.isArray(rows) || isRecord(rows) ? rows : undefined;
      const f = entries?.[0];
      return isRecord(f) && Object.keys(f).length === 6 && BUILT_IN_PUBLIC_REFERENCE_NAMES.has(JSON.stringify([f.id, f.name, f.start, f.end, f.strand, f.type])) ? "" : line;
    } catch { return line; }
  }) : source;
  const proseFrontmatter = reference.publicSequenceWhitelist ? publicReferenceProseValue(frontmatter, reference.publicSequenceWhitelist) : frontmatter;
  const evidence: PrivateReferenceEvidence = {
    source, identityKey, identities, normalizedText: normalizePrivateProse(source.normalize("NFC")), sequenceRuns, molecules: sequenceMolecules(source), dnaKmers, proteinKmers,
    identifiers: distinctivePrivateIdentifiers(source, frontmatter ?? {}), headings: distinctivePrivateHeadings(source),
    spans: distinctivePrivateTextSpans(proseSource, archiveEvidence, proseFrontmatter), runs: new Set(),
    referenceLinks: privateReferenceLinks(source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u, "")),
  };
  for (const span of new Set([...evidence.spans, ...privateRunTextsOf(proseSource, proseFrontmatter)])) addPrivateRuns(span, evidence.runs);
  privateEvidenceCache.set(reference, evidence);
  return evidence;
}

/** Build one reference's private evidence ahead of matching, so a planner can
 * spread that work over its slices. Errors are left for the matching call. */
export function prepareNotebookExportPrivateReference(reference: NotebookExportPrivateReference): void {
  if (!reference.privateText) return;
  try {
    privateReferenceEvidence(reference);
  } catch {
    // The first match rebuilds the evidence and reports the error where it always has.
  }
}

/** Public residue provenance cannot affect an identity-only reference set. */
export function notebookExportPrivateReferencesHaveSequences(references: readonly NotebookExportPrivateReference[]): boolean {
  return references.some(reference => privateReferenceEvidence(reference).sequenceRuns.length > 0
    || (!isAgentLedgerPath(reference.path, "ledger") && sequenceMolecules(reference.privateText ?? "").length > 0));
}

interface PrivateReferenceStamp {
  id?: string;
  privateText?: string;
  title?: string;
  path: string;
  aliases: readonly string[];
  publicIdentities?: ReadonlySet<string>;
  withheldFrom?: readonly string[];
  dnaKmers?: ReadonlySet<string>;
  proteinKmers?: ReadonlySet<string>;
}
const privateTextTermsCache = new WeakMap<object, {
  matcher: PrivateTextMatcher;
  stamps: PrivateReferenceStamp[];
  // Shared whitelist sets are copied and compared only once per lookup.
  sets: Map<ReadonlySet<string>, ReadonlySet<string>>;
}>();

function privateReferenceStamp(reference: NotebookExportPrivateReference): PrivateReferenceStamp {
  return { id: reference.id, privateText: reference.privateText, title: reference.title, path: reference.path,
    aliases: [...(reference.aliases ?? [])], publicIdentities: reference.publicIdentityWhitelist, withheldFrom: reference.withheldFrom,
    dnaKmers: reference.publicSequenceWhitelist?.dnaKmers,
    proteinKmers: reference.publicSequenceWhitelist?.proteinKmers };
}
const privateTextWordCharacter = /[\p{L}\p{N}_]/u;

function privateTextMatcher(references: readonly NotebookExportPrivateReference[]): PrivateTextMatcher {
  // Compare immutable snapshots without rebuilding evidence or serializing it
  // on every report. Callers may edit the same arrays and Sets in place.
  const hit = privateTextTermsCache.get(references);
  if (hit && capturedPrivateReferences.has(references)) return hit.matcher;
  if (hit && hit.stamps.length === references.length) {
    let unchanged = true;
    for (let i = 0; i < references.length && unchanged; i++) {
      const reference = references[i], stamp = hit.stamps[i];
      const aliases = reference.aliases;
      unchanged = reference.id === stamp.id && reference.privateText === stamp.privateText && reference.title === stamp.title
        && reference.path === stamp.path && (aliases?.length ?? 0) === stamp.aliases.length
        && reference.publicIdentityWhitelist === stamp.publicIdentities && reference.withheldFrom === stamp.withheldFrom
        && reference.publicSequenceWhitelist?.dnaKmers === stamp.dnaKmers
        && reference.publicSequenceWhitelist?.proteinKmers === stamp.proteinKmers;
      for (let k = 0; unchanged && k < stamp.aliases.length; k++) unchanged = aliases![k] === stamp.aliases[k];
    }
    for (const [current, snapshot] of hit.sets) {
      if (!unchanged || current.size !== snapshot.size) { unchanged = false; break; }
      for (const value of current) if (!snapshot.has(value)) { unchanged = false; break; }
    }
    if (unchanged) return hit.matcher;
  }
  const values = new Map<string, string>();
  const termOwners = new Map<string, NotebookExportPrivateReference>();
  let currentReference: NotebookExportPrivateReference;
  const privateContentTerms = new Set<string>();
  const dnaKmers = new Set<string>();
  const proteinKmers = new Set<string>();
  const referenceLinks = new Set<string>();
  const runs = new Set<string>();
  const withheld = new Map<string, WithheldSequenceEvidence[]>();
  const publicWhitelist = references.find((reference) => reference.publicSequenceWhitelist)?.publicSequenceWhitelist;
  const publicIdentities = new Set([
    ...PUBLIC_SOURCE_IDENTIFIER_LABELS,
    ...references.flatMap((reference) => [...(reference.publicIdentityWhitelist ?? [])]),
  ].map((value) => normalizePrivateProse(value.normalize("NFC"))));
  const add = (value: string | undefined, fromPrivateContent = false, plainText = false): void => {
    if (!value) return;
    const clean = plainText ? value : normalizePrivateProse(value.normalize("NFC"));
    if (!clean) return;
    const key = clean.toLocaleLowerCase("en-US");
    if (publicIdentities.has(key)) return;
    if (!values.has(key)) { values.set(key, clean); termOwners.set(key, currentReference); }
    if (fromPrivateContent) privateContentTerms.add(key);
  };
  for (const reference of references) {
    currentReference = reference;
    const pathName = basename(reference.path);
    // Keep the ledger in the explicit-link matcher, but its system name is public prose.
    if (!isAgentLedgerPath(reference.path, "ledger")) {
      addPrivateIdentity(add, reference.title);
      addPrivateIdentity(add, pathName);
      addPrivateIdentity(add, stripMarkdownExtension(pathName));
      // Always match explicit vault-relative paths even when the basename is a short common word.
      const fullPath = reference.path.normalize("NFC").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (fullPath.includes("/")) {
        const fullPathNoExt = stripMarkdownExtension(fullPath);
        add(fullPath);
        add(fullPath, false, true);
        add(fullPathNoExt);
        add(fullPathNoExt, false, true);
      } else if (/\.md$/i.test(fullPath)) {
        add(fullPath);
        add(fullPath, false, true);
      }
      for (const alias of reference.aliases ?? []) addPrivateIdentity(add, alias);
    }
    if (reference.privateText) {
      const evidence = privateReferenceEvidence(reference);
      const privateKmers = privateSequenceKmersOutsideWhitelist(evidence.dnaKmers, evidence.proteinKmers, publicWhitelist);
      for (const kmer of privateKmers.dnaKmers) dnaKmers.add(kmer);
      for (const kmer of privateKmers.proteinKmers) proteinKmers.add(kmer);
      for (const identifier of evidence.identifiers) add(identifier, true);
      for (const heading of evidence.headings) add(heading, false, true);
      for (const span of evidence.spans) for (const term of privateProseExactTerms(span)) add(term, true, true);
      for (const run of evidence.runs) runs.add(run);
      for (const pair of evidence.referenceLinks) referenceLinks.add(pair);
      for (const path of reference.withheldFrom ?? []) {
        const key = path.toLocaleLowerCase("en-US"), list = withheld.get(key);
        if (list) list.push(withheldSequenceEvidence(evidence)); else withheld.set(key, [withheldSequenceEvidence(evidence)]);
      }
    }
  }
  const terms = [...values.values()].sort((left, right) => right.length - left.length);
  const termReferences = terms.map(term => termOwners.get(term.toLocaleLowerCase("en-US"))!);
  const nodes: PrivateTextMatcher["nodes"] = [{ next: new Map(), failure: 0, output: [] }];
  for (let termIndex = 0; termIndex < terms.length; termIndex++) {
    let node = 0;
    const term = terms[termIndex].toLocaleLowerCase("en-US");
    for (let index = 0; index < term.length; index++) {
      const char = term[index];
      let child = nodes[node].next.get(char);
      if (child === undefined) {
        child = nodes.length;
        nodes[node].next.set(char, child);
        nodes.push({ next: new Map(), failure: 0, output: [] });
      }
      node = child;
    }
    nodes[node].output.push(termIndex);
  }
  const queue: number[] = [];
  for (const child of nodes[0].next.values()) queue.push(child);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const nodeIndex = queue[cursor];
    for (const [char, child] of nodes[nodeIndex].next) {
      queue.push(child);
      let failure = nodes[nodeIndex].failure;
      while (failure > 0 && !nodes[failure].next.has(char)) failure = nodes[failure].failure;
      const fallback = nodes[failure].next.get(char);
      nodes[child].failure = fallback !== undefined && fallback !== child ? fallback : 0;
      nodes[child].output.push(...nodes[nodes[child].failure].output);
    }
  }
  const privateDestinations = privateReferenceMatcher([...references]).identities;
  const matcher = { publicSequenceWhitelist: publicWhitelist, privateDestinations, publishedNotes: publishedNoteContexts.get(references), terms, termReferences, nodes, privateContentTerms, dnaKmers, proteinKmers, referenceLinks, runs, withheld };
  const stamps = references.map(privateReferenceStamp);
  const sets = new Map<ReadonlySet<string>, ReadonlySet<string>>();
  for (const stamp of stamps) for (const set of [stamp.publicIdentities, stamp.dnaKmers, stamp.proteinKmers]) {
    if (set && !sets.has(set)) sets.set(set, new Set(set));
  }
  privateTextTermsCache.set(references, { matcher, stamps, sets });
  return matcher;
}

function addPrivateIdentity(add: (value: string | undefined, fromPrivateContent?: boolean) => void, value: string | undefined): void {
  if (!value) return;
  const clean = value.normalize("NFC").trim();
  if (isCommonShortPrivateIdentity(clean)) return;
  add(clean);
}

// MolBio's generated activity log is the only fence in a callout that is not
// evidence. Any other MolBio block in a callout, such as a plasmid's
// description, is the scientist's text.
const GENERATED_ACTIVITY_CALLOUT = /^>[ \t]*```molbio-activity-v1[ \t]*\r?\n[\s\S]*?^>[ \t]*```[ \t]*$/gim;

function distinctivePrivateTextSpans(source: string, archiveEvidence = readGenBankArchiveEvidence(source), frontmatter = parseSourceFrontmatter(source).frontmatter): string[] {
  let body = source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  body = body.replace(GENERATED_ACTIVITY_CALLOUT, "");
  const spans = new Set<string>();
  for (const span of privateFrontmatterProseSpans(frontmatter)) spans.add(span);
  for (const span of archiveEvidence.spans) addLongTextSpan(span, spans);
  for (const span of privateProseSpans(body)) spans.add(span);
  return [...spans];
}

/** Every rendered private string, under any key, for the six-word runs. */
function privateRunTextsOf(source: string, frontmatter: Record<string, unknown> | null): string[] {
  const body = source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "")
    .replace(GENERATED_ACTIVITY_CALLOUT, "");
  return [...privateRunTexts(body), ...privateFrontmatterRunTexts(frontmatter)];
}

function addLongTextSpan(value: string, spans: Set<string>): void {
  for (const span of privateProseSpans(value)) {
    if (span.length >= 40) spans.add(span);
  }
}

function privateBiologicalSequenceRuns(source: string, archiveEvidence = readGenBankArchiveEvidence(source), frontmatter = parseSourceFrontmatter(source).frontmatter) {
  return readPrivateBiologicalSequenceRuns(source, frontmatter, archiveEvidence);
}

/** Remove one explicitly blocked relationship from an exported Markdown copy. */
export function omitNotebookExportPrivateReferenceFromContent(
  source: string,
  sourcePath: string,
  target: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
  identity?: NotebookExportPrivateReference,
): string {
  const references = [{ path: target, ...identity, privateText: undefined }];
  let projected = source;
  const captured = parseSourceFrontmatter(projected);
  if (captured.present && captured.frontmatter) {
    projected = mutateSourceFrontmatter(projected, (frontmatter) => {
      const next = omitReferenceValue(frontmatter, "", target, sourcePath, resolveLinkpath, 0, undefined, true);
      if (isRecord(next)) {
        for (const key of Object.keys(frontmatter)) delete frontmatter[key];
        Object.assign(frontmatter, next);
      }
    });
  }
  projected = omitMarkdownReferenceLinks(projected, target, sourcePath, resolveLinkpath);
  try {
    const block = locatePlasmidBlock(projected);
    const body = projected.slice(block.bodyStart, block.bodyEnd);
    const omittedBody = omitMarkdownReferenceLinks(body, target, sourcePath, resolveLinkpath);
    if (omittedBody !== body) {
      projected = projected.slice(0, block.bodyStart) + omittedBody + projected.slice(block.bodyEnd);
    }
  } catch {
    // Notes without a plasmid block need no structured-link pass here.
  }
  projected = omitCloningProvenanceReference(projected, target, sourcePath, resolveLinkpath, references);
  // PCR's generated descriptions name the template outside its links too.
  return projected.replace(/^(?:- (?:Source|Template):|PCR product ).*$/gm,
    line => projectNotebookExportPrivacyText(line, sourcePath, "parent", references));
}

/** Bases a saved cloning product took from one omitted parent, by its
 * recorded input fragments: undefined when the target is no input, NaN when
 * a fragment's size is not recorded. */
export function notebookExportParentBases(
  source: string,
  sourcePath: string,
  target: string,
  parentSource = "",
  resolveLinkpath?: NotebookExportLinkpathResolver,
): number | undefined {
  const metadata = readStoredCloningNoteMetadata(source);
  const fragments = metadata["molbio-input-fragments"];
  const revisions = metadata["molbio-source-revisions"];
  let bases: number | undefined;
  for (const fragment of Array.isArray(fragments) ? fragments : []) {
    if (!isRecord(fragment) || !structuredEntryReferencesTarget(fragment, target, sourcePath, resolveLinkpath)) continue;
    const saved = Array.isArray(revisions) ? revisions.find((record: unknown): record is Record<string, unknown> => isRecord(record)
      && record.revision === fragment.revision && structuredEntryReferencesTarget(record, target, sourcePath, resolveLinkpath)) : undefined;
    let length = Number(fragment.sourceLength ?? saved?.sourceLength) || NaN;
    if (!Number.isSafeInteger(length) || length < 1) length = NaN;
    if (!Number.isFinite(length) && fragment.revision === computeVaultRevision(parentSource)) {
      try { length = readPlasmidSequenceContext(parentSource).length || NaN; } catch { /* size stays unknown */ }
    }
    const start = Number(fragment.selectedRegionStart), end = Number(fragment.selectedRegionEnd);
    bases = (bases ?? 0) + (fragment.selectedRegionKind === "full-note" ? length
      : fragment.selectedRegionKind === "range" && start > 0 && end > 0 ? (end >= start ? end - start + 1 : length - start + 1 + end)
      : NaN);
  }
  if (bases === undefined && Array.isArray(revisions) && revisions.some(record => isRecord(record)
    && structuredEntryReferencesTarget(record, target, sourcePath, resolveLinkpath))) bases = NaN;
  return bases;
}

/** Remove the omitted parent from hidden provenance and native evidence in
 * the package copy. The original saved result remains unchanged. */
function omitCloningProvenanceReference(
  source: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
  references: readonly NotebookExportPrivateReference[] = [],
): string {
  const metadata = readStoredCloningNoteMetadata(source);
  const prune = (value: unknown): unknown => omitReferenceValue(value, "", target, sourcePath, resolveLinkpath, 0, references);
  const pruned = prune(metadata) as Record<string, unknown>;
  let projected = JSON.stringify(pruned) === JSON.stringify(metadata) ? source : writeCloningNoteMetadata(source, pruned);
  for (const { body, closed } of jsonFenceBodies(projected)) {
    let record: unknown;
    try { record = JSON.parse(body); } catch { continue; }
    if (!closed || !isNativeRecord(record)) continue;
    const kept = prune(record) as Record<string, unknown>;
    if (JSON.stringify(kept.sources) !== JSON.stringify(record.sources)) {
      if (isRecord(kept.report)) delete kept.report.isPrivate;
      kept.omittedPrivateSources = true;
    }
    const clean = JSON.stringify(kept, null, 2);
    if (clean === JSON.stringify(record, null, 2)) continue;
    projected = projected.replace(/\r\n?/g, "\n").replace(body, clean);
  }
  return projected;
}

/** Return a detached structured value with one blocked relationship removed. */
export function omitNotebookExportPrivateReferenceFromValue(
  value: unknown,
  sourcePath: string,
  target: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): unknown {
  return omitReferenceValue(value, "", target, sourcePath, resolveLinkpath, 0);
}

function omitReferenceValue(
  value: unknown,
  field: string,
  target: string,
  sourcePath: string,
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  depth: number,
  references?: readonly NotebookExportPrivateReference[],
  anyField = false,
): unknown {
  if (depth > 32) return references ? undefined : value;
  if (typeof value === "string") {
    const withoutMarkdownLink = /\[\[|\]\(/.test(value)
      ? omitMarkdownReferenceLinks(value, target, sourcePath, resolveLinkpath)
      : value;
    if (references) return withoutMarkdownLink !== value || isStandaloneReferenceValue(value, target, sourcePath, resolveLinkpath)
      ? undefined : projectNotebookExportPrivacyText(value, sourcePath, "parent", references);
    // A value that was only the link goes, rather than staying as "".
    if (withoutMarkdownLink !== value) return withoutMarkdownLink.trim() ? withoutMarkdownLink : undefined;
    // Share stops at a plain path in any Property (`protocol:`, `related:`),
    // so the same value goes with the link.
    return (anyField || isStructuredReferenceField(field))
      && !isStableObjectIdentityField(field)
      && isStandaloneReferenceValue(value, target, sourcePath, resolveLinkpath)
      ? undefined
      : value;
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (isRecord(item) && structuredEntryReferencesTarget(item, target, sourcePath, resolveLinkpath)) return [];
      const next = omitReferenceValue(item, field, target, sourcePath, resolveLinkpath, depth + 1, references, anyField);
      return next === undefined ? [] : [next];
    });
  }
  if (!isRecord(value)) return value;
  if (references && depth && structuredEntryReferencesTarget(value, target, sourcePath, resolveLinkpath)) return undefined;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const projected = omitReferenceValue(child, key, target, sourcePath, resolveLinkpath, depth + 1, references, anyField);
    if (projected !== undefined) next[key] = projected;
  }
  return next;
}

function structuredEntryReferencesTarget(
  value: Record<string, unknown>,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  return Object.entries(value).some(([key, child]) => (
    isStructuredReferenceField(key)
    && typeof child === "string"
    && isStandaloneReferenceValue(child, target, sourcePath, resolveLinkpath)
  ));
}

function isStableObjectIdentityField(field: string): boolean {
  const key = field.toLowerCase().replace(/[\s_-]+/g, "");
  return key === "id" || key === "molbioid" || key === "citekey";
}

function isStandaloneReferenceValue(
  value: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  const clean = value.trim();
  if (isDirectReferenceValue(clean, target, sourcePath, resolveLinkpath)) return true;
  const wiki = clean.match(/^!?\[\[([^\]]+)\]\]$/);
  if (wiki) return isExactReferenceValue(wiki[1].split("|", 2)[0].trim(), target, sourcePath, resolveLinkpath);
  const markdown = clean.match(/^!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)$/);
  if (markdown) return isExactReferenceValue(markdown[1] ?? markdown[2] ?? "", target, sourcePath, resolveLinkpath);
  return false;
}

function isDirectReferenceValue(
  value: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  const direct = value.replace(/#[^#]*$/, "").trim();
  if (referenceKey(direct) === referenceKey(target)) return true;
  if (!resolveLinkpath) return false;
  try {
    const candidatePath = resolveLinkpath(direct, sourcePath);
    const targetPath = resolveLinkpath(target, sourcePath);
    return Boolean(candidatePath && targetPath && referenceKey(candidatePath) === referenceKey(targetPath));
  } catch {
    // The privacy check will keep the export blocked if link resolution is unsafe.
    return false;
  }
}

function isExactReferenceValue(
  value: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  const candidateTargets = extractNotebookReferenceTargets(value);
  if (candidateTargets.length === 0) candidateTargets.push(value.trim());
  const expectedKey = referenceKey(target);
  for (const candidate of candidateTargets) {
    if (referenceKey(candidate) === expectedKey) return true;
    if (!resolveLinkpath) continue;
    try {
      const candidatePath = resolveLinkpath(candidate, sourcePath);
      const targetPath = resolveLinkpath(target, sourcePath);
      if (candidatePath && targetPath && referenceKey(candidatePath) === referenceKey(targetPath)) return true;
    } catch {
      // The privacy check will keep the export blocked if link resolution is unsafe.
    }
  }
  return false;
}

function omitMarkdownReferenceLinks(
  source: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): string {
  const lines = source.split(/(?<=\n)/);
  const privateReferenceLabels = new Set<string>();
  let scanFence: { marker: string; minimum: number } | null = null;
  for (const lineWithEnding of lines) {
    const line = lineWithEnding.replace(/\r?\n$/, "");
    const opening = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (!scanFence && opening) {
      scanFence = { marker: opening[1][0], minimum: opening[1].length };
      continue;
    }
    if (scanFence) {
      const marker = scanFence.marker === "`" ? "`" : "~";
      if (new RegExp(`^[ \\t]{0,3}${marker}{${scanFence.minimum},}[ \\t]*$`).test(line)) scanFence = null;
      continue;
    }
    const definition = line.match(/^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/);
    if (definition && isExactReferenceValue(definition[2] ?? definition[3] ?? "", target, sourcePath, resolveLinkpath)) {
      privateReferenceLabels.add(normalizeMarkdownReferenceLabel(definition[1]));
    }
  }
  let fence: { marker: string; minimum: number } | null = null;
  return lines.map((lineWithEnding) => {
    const line = lineWithEnding.replace(/\r?\n$/, "");
    const opening = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (!fence && opening) {
      fence = { marker: opening[1][0], minimum: opening[1].length };
      return lineWithEnding;
    }
    if (fence) {
      const marker = fence.marker === "`" ? "`" : "~";
      if (new RegExp(`^[ \\t]{0,3}${marker}{${fence.minimum},}[ \\t]*$`).test(line)) fence = null;
      return lineWithEnding;
    }
    const definition = line.match(/^(\s{0,3})\[([^\]]+)\]:(\s*)(?:<([^>]+)>|(\S+)).*$/);
    if (definition && privateReferenceLabels.has(normalizeMarkdownReferenceLabel(definition[2]))) {
      return lineWithEnding.endsWith("\r\n") ? "\r\n" : lineWithEnding.endsWith("\n") ? "\n" : "";
    }
    // One list comma goes with the link: "[[A]], [[B]]." keeps "[[A]].".
    let replaced = line.replace(/!?\[\[([^\]]+)\]\]/g, (match, inner: string) => {
      const rawTarget = wikiLinkTarget(inner).trim().replace(/#[^#]*$/, "");
      return isExactReferenceValue(rawTarget, target, sourcePath, resolveLinkpath) ? "\uE000" : match;
    }).replace(/,[ \t]*\uE000|\uE000(?:[ \t]*,)?/g, "");
    replaced = omitInlineMarkdownLinks(replaced, target, sourcePath, resolveLinkpath);
    if (privateReferenceLabels.size > 0) {
      replaced = replaced.replace(/!?\[([^\]]+)\](?:\s*\[([^\]]*)\])?/g, (match, first: string, second: string | undefined, offset: number, whole: string) => {
        if (whole[offset + match.length] === "(") return match;
        const label = normalizeMarkdownReferenceLabel(second || first);
        return privateReferenceLabels.has(label) ? "" : match;
      });
    }
    if (replaced === line) return lineWithEnding;
    // A list item that held only the link goes with it.
    if (/^[ \t]*(?:[-*+]|\d+[.)])[ \t]*$/.test(replaced)) return "";
    replaced = replaced.replace(/[ \t]+([.,;:!?])/g, "$1").replace(/[ \t]{2,}/g, " ");
    // So does a "Derived from" line that held only links.
    if (/^Derived from\.?[ \t]*$/.test(replaced)) return "";
    return replaced + lineWithEnding.slice(line.length);
  }).join("");
}

function omitInlineMarkdownLinks(
  source: string,
  target: string,
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): string {
  const opener = /!?\[([^\]]*)\]\(/g;
  let output = "";
  let cursor = 0;
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const parsed = parseInlineMarkdownDestination(source, opener.lastIndex);
    if (!parsed) continue;
    const wholeStart = match.index;
    output += source.slice(cursor, wholeStart);
    const whole = source.slice(wholeStart, parsed.end);
    output += isExactReferenceValue(parsed.destination.replace(/#[^#]*$/, ""), target, sourcePath, resolveLinkpath)
      ? ""
      : whole;
    cursor = parsed.end;
    opener.lastIndex = parsed.end;
  }
  return cursor === 0 ? source : output + source.slice(cursor);
}

export function parseInlineMarkdownDestination(
  source: string,
  start: number,
): { destination: string; destinationStart: number; destinationEnd: number; end: number } | undefined {
  let cursor = start;
  while (/\s/.test(source[cursor] ?? "")) cursor += 1;
  let destination = "";
  let destinationStart = cursor, destinationEnd: number;
  if (source[cursor] === "<") {
    cursor += 1;
    destinationStart = cursor;
    while (cursor < source.length && source[cursor] !== ">") {
      if (source[cursor] === "\\" && cursor + 1 < source.length) cursor += 1;
      destination += source[cursor++];
    }
    if (source[cursor] !== ">") return undefined;
    destinationEnd = cursor;
    cursor += 1;
  } else {
    let depth = 0;
    while (cursor < source.length) {
      const character = source[cursor];
      if (character === "\\" && cursor + 1 < source.length) {
        destination += source[cursor + 1];
        cursor += 2;
        continue;
      }
      if (character === "(") {
        depth += 1;
        destination += character;
        cursor += 1;
        continue;
      }
      if (character === ")") {
        if (depth === 0) break;
        depth -= 1;
        destination += character;
        cursor += 1;
        continue;
      }
      if (/\s/.test(character) && depth === 0) break;
      destination += character;
      cursor += 1;
    }
    destinationEnd = cursor;
  }
  let depth = 0;
  while (cursor < source.length) {
    if (source[cursor] === "(") depth += 1;
    else if (source[cursor] === ")") {
      if (depth === 0) return { destination, destinationStart, destinationEnd, end: cursor + 1 };
      depth -= 1;
    }
    cursor += 1;
  }
  return undefined;
}

function normalizeMarkdownReferenceLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

function redactGeneratedText(value: string, references: readonly NotebookExportPrivateReference[]): string {
  const matcher = privateTextMatcher(references);
  const matches = findPrivateTextMatches(value, matcher, "private-content");
  if (matches.length === 0) return value;
  let output = "";
  let cursor = 0;
  for (const match of matches) {
    output += value.slice(cursor, match.start) + "withheld";
    cursor = match.end;
  }
  return output + value.slice(cursor);
}

function redactStructuredReportJson(source: string, references: readonly NotebookExportPrivateReference[]): string {
  if (!/^##[ \t]+Structured report[ \t]*$/im.test(source)) return source;
  const ranges = structuredReportJsonRanges(source);
  if (ranges.length === 0) return source;
  const matcher = privateTextMatcher(references);
  if (matcher.privateContentTerms.size === 0 && matcher.runs.size === 0 && matcher.dnaKmers.size === 0 && matcher.proteinKmers.size === 0) return source;
  let projected = source;
  for (const range of ranges.reverse()) {
    const jsonSource = source.slice(range.bodyStart, range.bodyEnd);
    // Plain JSON text is also scanned below with the normal report matcher.
    // Decode only escaped strings, where a writer escape can break a word
    // boundary between private prose and the preceding JSON escape letter.
    if (!/\\(?:[bfnrtu"\\/])/.test(jsonSource)) continue;
    const containsPrivateText = [...decodedExportPayloadText(jsonSource)].some((candidate) => (
      findPrivateTextMatches(candidate, matcher, "private-content").length > 0
    ));
    if (!containsPrivateText) continue;
    let report: unknown;
    try {
      report = JSON.parse(jsonSource);
    } catch {
      // The structured-report validator reports malformed cells before projection.
      continue;
    }
    const redacted = redactStructuredJsonStrings(report, references);
    if (!redacted.changed) continue;
    const newline = jsonSource.includes("\r\n") ? "\r\n" : "\n";
    const trailingNewline = jsonSource.match(/(?:\r\n|\r|\n)$/)?.[0] ?? "";
    const serialized = JSON.stringify(redacted.value, null, 2).replace(/\n/g, newline) + trailingNewline;
    projected = projected.slice(0, range.bodyStart) + serialized + projected.slice(range.bodyEnd);
  }
  return projected;
}

function structuredReportJsonRanges(source: string): Array<{ bodyStart: number; bodyEnd: number }> {
  const ranges: Array<{ bodyStart: number; bodyEnd: number }> = [];
  const lines = source.split(/(?<=\n)/);
  let inStructuredReport = false;
  let fence: { marker: "`" | "~"; minimum: number; bodyStart: number } | undefined;
  let offset = 0;
  for (const segment of lines) {
    const line = segment.replace(/\r?\n$/, "").replace(/\r$/, "");
    if (fence) {
      const markerPattern = fence.marker === "`" ? "`" : "~";
      if (new RegExp(`^[ \\t]{0,3}${markerPattern}{${fence.minimum},}[ \\t]*$`).test(line)) {
        ranges.push({ bodyStart: fence.bodyStart, bodyEnd: offset });
        fence = undefined;
      }
    } else {
      if (inStructuredReport && /^##[ \t]+/.test(line)) inStructuredReport = false;
      if (/^##[ \t]+Structured report[ \t]*$/i.test(line)) inStructuredReport = true;
      if (inStructuredReport) {
        const opening = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*json(?:[ \t]+.*)?$/i);
        if (opening) {
          fence = {
            marker: opening[1][0] as "`" | "~",
            minimum: opening[1].length,
            bodyStart: offset + segment.length,
          };
        }
      }
    }
    offset += segment.length;
  }
  return ranges;
}

function redactStructuredJsonStrings(
  value: unknown,
  references: readonly NotebookExportPrivateReference[],
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const redacted = redactGeneratedText(value, references);
    return { value: redacted, changed: redacted !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const result = redactStructuredJsonStrings(item, references);
      changed ||= result.changed;
      return result.value;
    });
    return { value: items, changed };
  }
  if (!isRecord(value)) return { value, changed: false };
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const result = redactStructuredJsonStrings(item, references);
    changed ||= result.changed;
    return [key, result.value] as const;
  });
  return { value: Object.fromEntries(entries), changed };
}

function decodedExportPayloadText(source: string): Generator<string>;
function decodedExportPayloadText(source: string, tagged: true): Generator<{ text: string; whole: boolean }>;
function* decodedExportPayloadText(source: string, tagged = false): Generator<string | { text: string; whole: boolean }> {
  const queue = [{ text: source, whole: true }];
  const seen = new Set<string>();
  let cursor = 0;
  while (cursor < queue.length) {
    const candidate = queue[cursor++], value = candidate.text, key = `${Number(candidate.whole)}\0${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    yield tagged ? candidate : value;

    if (value.includes("\\")) {
      const jsonStrings = /"(?:\\.|[^"\\])*"/gs;
      for (const match of value.matchAll(jsonStrings)) {
        if (!match[0].includes("\\")) continue;
        try {
          const decoded: unknown = JSON.parse(match[0]);
          if (typeof decoded === "string" && decoded !== match[0]) queue.push({ text: decoded, whole: false });
        } catch {
          // Non-JSON quoted text is still checked in its original representation.
        }
      }
    }

    if (/%[0-9a-f]{2}/i.test(value)) {
      try {
        const decoded = decodeURIComponent(value);
        if (decoded !== value) queue.push({ text: decoded, whole: candidate.whole });
      } catch {
        // An incomplete percent escape is not a writer encoding.
      }
    }

    if (/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/i.test(value)) {
      const decoded = value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity) => {
        const lower = entity.toLowerCase();
        if (lower === "&amp;") return "&";
        if (lower === "&lt;") return "<";
        if (lower === "&gt;") return ">";
        if (lower === "&quot;") return '"';
        if (lower === "&apos;") return "'";
        const hex = lower.startsWith("&#x");
        const digits = entity.slice(hex ? 3 : 2, -1);
        const codePoint = Number.parseInt(digits, hex ? 16 : 10);
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      });
      if (decoded !== value) queue.push({ text: decoded, whole: candidate.whole });
    }
  }
}

function projectGeneratedReportText(
  value: string,
  sourcePath: string,
  references: readonly NotebookExportPrivateReference[],
  decisions: readonly NotebookExportPrivacyDecision[] = [],
  fieldPath = "content",
): { content: string; reviewOccurrences: NotebookExportPlainTextOccurrence[] } {
  value = redactStructuredReportJson(value, references);
  const matches = findPrivateTextMatches(value, privateTextMatcher(references), "all", true, sourcePath);
  if (matches.length === 0) return { content: value, reviewOccurrences: [] };
  const lineStarts = [0];
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "\n") lineStarts.push(index + 1);
  }
  const reviewOccurrences = matches.flatMap((match) => {
    if (match.privateProvenance) return [];
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (lineStarts[middle] <= match.start) low = middle;
      else high = middle;
    }
    return [{
      sourcePath,
      line: low + 1,
      matchedText: match.text,
      kind: "note-text" as const,
      fieldPath,
      startColumn: match.start - lineStarts[low],
      endColumn: match.end - lineStarts[low],
      ...explainPrivateMatch(match, references),
    }];
  });
  const content = projectNotebookExportPrivacyText(value, sourcePath, fieldPath, references, decisions, "note-text", true);
  return {
    content,
    reviewOccurrences: dedupePlainTextOccurrences(reviewOccurrences),
  };
}

function redactGeneratedMarkdownRegions(source: string, references: readonly NotebookExportPrivateReference[]): string {
  const region = new RegExp(
    `(^${escapeRegExp(CLONING_PROVENANCE_START)}\\r?\\n)([\\s\\S]*?)(^${escapeRegExp(CLONING_PROVENANCE_END)}\\r?$)`,
    "gm",
  );
  return source.replace(region, (_match, opening: string, body: string, closing: string) => (
    opening + redactGeneratedText(body, references) + closing
  ));
}

function findPrivateTextMatches(
  value: string,
  matcher: PrivateTextMatcher,
  mode: "all" | "identity" | "private-content" = "all",
  allowPublicReferences = true,
  sourcePath = "",
  decodeYaml = true,
): Array<{ start: number; end: number; text: string; privateProvenance: boolean; biologicalSequence?: true; sequence?: string; sequenceWitness?: string; reference?: NotebookExportPrivateReference; replacement?: string; withheld?: true; listed?: true }> {
  if (matcher.terms.length === 0 && matcher.runs.size === 0 && matcher.dnaKmers.size === 0 && matcher.proteinKmers.size === 0 && !hasPrivateSequenceEvidence(matcher)) return [];
  const visible: MappedPrivacyText & { links: PrivacyLinkRange[] } = normalizePrivateProseWithOffsets(value);
  const literal: MappedPrivacyText = /[<[`&%\\]/.test(value) ? publishedPrivacyText(value) : visible;
  const candidates: Array<{ start: number; end: number; text: string; privateProvenance: boolean; biologicalSequence?: true; sequence?: string; sequenceWitness?: string; reference?: NotebookExportPrivateReference; replacement?: string; withheld?: true; listed?: true }> = [];
  // Only the raw note-path bytes belong to a published note. Subpaths and
  // labels remain ordinary text, including percent-encoded headings.
  const notePathLength = (destination: string) => destination.search(/[#^|]|%(?:23|5e|7c)/iu);
  const publishedPath = (destination: string) => {
    const path = normalizeLinkpath(destination);
    if (isExternalLinkpath(path) || !matcher.publishedNotes) return false;
    const resolved = path ? matcher.publishedNotes.resolve(path, sourcePath) : sourcePath;
    return Boolean(resolved && matcher.publishedNotes.paths.has(referenceKey(resolved))
      && ![path, basename(path), resolved, basename(resolved)].some(value => matcher.privateDestinations.has(referenceKey(value))));
  };
  const referenceCandidates: PrivacyLinkRange[] = allowPublicReferences
    ? publicReferenceRanges(visible, matcher.referenceLinks) : [];
  const destinationRanges: Array<{ start: number; end: number; reference: typeof referenceCandidates[number] }> = [];
  const vaultDestinations: Array<{ start: number; end: number }> = [];
  if (allowPublicReferences) for (const link of value.matchAll(/!?\[[^\]\n]*\]\(/gu)) {
    const parsed = parseInlineMarkdownDestination(value, link.index + link[0].length);
    if (!parsed) continue;
    if (publishedPath(parsed.destination)) {
      const length = notePathLength(value.slice(parsed.destinationStart, parsed.destinationEnd));
      vaultDestinations.push({ start: parsed.destinationStart, end: length < 0 ? parsed.destinationEnd : parsed.destinationStart + length });
    }
    const reference = referenceCandidates.find(reference =>
      reference.destination === parsed.destination && link.index <= visible.originalOffset(reference.start)
      && visible.originalOffset(reference.end, true) <= link.index + link[0].length - 2);
    if (reference && /^https?:\/\//iu.test(parsed.destination)) {
      destinationRanges.push({ start: parsed.destinationStart, end: parsed.destinationEnd, reference });
    }
  }
  if (allowPublicReferences) for (const link of value.matchAll(/!?\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/gu)) {
    const start = link.index + (link[0].startsWith("!") ? 3 : 2);
    if (publishedPath(link[1])) {
      const length = notePathLength(link[1]);
      vaultDestinations.push({ start, end: start + (length < 0 ? link[1].length : length) });
    }
  }
  // A repeated inline reference may contain a URL-shaped identifier (q5-pcr,
  // for example). The exception owns only that destination occurrence, and
  // private prose or biological sequences still prevent it.
  const visibleReferences = referenceCandidates.filter(link => (isExternalLinkpath(normalizeLinkpath(link.destination))
    || (link.image && /\.[^./]+$/u.test(normalizeLinkpath(link.destination)) && !/\.(?:md|markdown)$/iu.test(normalizeLinkpath(link.destination))))
    && findPrivateTextMatches(link.destination, matcher, "private-content", false, sourcePath)
      .every(match => !match.biologicalSequence && isUrlOnlyProse(match.text)
        && destinationRanges.some(range => range.reference === link)));
  const publicDestinations = destinationRanges.filter(range => visibleReferences.includes(range.reference));
  for (const plain of literal.text === visible.text ? [visible] : [visible, literal]) {
    const { text: normalized, originalOffset } = plain;
    // A label is public only where this note links it to the private destination.
    const references = plain === visible ? visibleReferences : [];
    const inside = (start: number, end: number) => vaultDestinations.some(range => range.start <= originalOffset(start)
      && originalOffset(end, true) <= range.end) || (plain === visible
      ? references.some((range: { start: number; end: number }) => range.start <= start && end <= range.end)
      : visibleReferences.some((range: { start: number; end: number }) => visible.originalOffset(range.start) <= originalOffset(start)
          && originalOffset(end, true) <= visible.originalOffset(range.end, true)));
    let node = 0;
    for (let index = 0; index < normalized.length; index++) {
      const char = normalized[index];
      let next = matcher.nodes[node].next.get(char);
      while (node > 0 && next === undefined) {
        node = matcher.nodes[node].failure;
        next = matcher.nodes[node].next.get(char);
      }
      node = next ?? 0;
      for (const termIndex of matcher.nodes[node].output) {
        const term = matcher.terms[termIndex];
        const privateProvenance = matcher.privateContentTerms.has(term.toLowerCase());
        if (mode === "identity" && privateProvenance) continue;
        if (mode === "private-content" && !privateProvenance) continue;
        const start = index - term.length + 1;
        const hasWordStart = privateTextWordCharacter.test(term[0]);
        const hasWordEnd = privateTextWordCharacter.test(term[term.length - 1]);
        if (hasWordStart && start > 0 && privateTextWordCharacter.test(normalized[start - 1])) continue;
        if (hasWordEnd && index + 1 < normalized.length && privateTextWordCharacter.test(normalized[index + 1])) continue;
        if (inside(start, index + 1)) continue;
        if (privateProvenance && publicDestinations.some(range => isUrlOnlyProse(term) &&
          range.start <= originalOffset(start) && originalOffset(index + 1, true) <= range.end)) continue;
        const text = value.slice(originalOffset(start), originalOffset(index + 1, true));
        candidates.push({
          start: originalOffset(start),
          end: originalOffset(index + 1, true),
          text,
          privateProvenance,
          reference: matcher.termReferences[termIndex],
          // A private line of 40 or more bases is a sequence match, so a sequence field reads it as N.
          ...(/^[ACGTURYKMSWBDHVN]{40,}$/i.test(text) ? { biologicalSequence: true as const } : {}),
        });
      }
    }
    // Six words copied from private prose are withheld with the punctuation
    // that ends them, as a copied private sentence is.
    if (mode !== "identity") {
      for (const run of privateRunRanges(normalized, matcher.runs, inside)) {
        // Only punctuation that follows in the source, not past a link's "](…)".
        const tail = normalized.slice(run.end).match(/^[.!?\u3002\uff01\uff1f]+["'\u2019\u201d)\]]*/u)?.[0] ?? "";
        let start = originalOffset(run.start), end = originalOffset(run.end, true);
        if (value.startsWith(tail, end)) end += tail.length;
        // A run that crosses a link's edge takes the whole link, so no bracket is left open.
        for (const link of value.matchAll(/!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)/gu)) {
          const linkEnd = link.index + link[0].length;
          if (link.index < end && start < linkEnd && (start < link.index || end > linkEnd) && (start > link.index || end < linkEnd)) {
            start = Math.min(start, link.index);
            end = Math.max(end, linkEnd);
          }
        }
        // A withheld range never merges separate list items into one.
        let from = start;
        for (const item of value.slice(start, end).matchAll(/\r?\n[ \t>]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]*)?/gu)) {
          const lineEnd = start + item.index;
          if (lineEnd > from) candidates.push({ start: from, end: lineEnd, text: value.slice(from, lineEnd), privateProvenance: true });
          from = lineEnd + item[0].length;
        }
        if (end > from) candidates.push({ start: from, end, text: value.slice(from, end), privateProvenance: true });
      }
    }
  }
  for (const match of privateSequenceMatches(value, matcher.dnaKmers, matcher.proteinKmers, matcher.publicSequenceWhitelist)) {
    candidates.push({ ...match, sequenceWitness: privateBiologicalSequenceMatchWitness(match), privateProvenance: true, biologicalSequence: true });
  }
  for (const evidence of matcher.withheld.get(sourcePath.toLocaleLowerCase("en-US")) ?? []) {
    for (const match of privateSequenceMatches(value, evidence.dnaKmers, evidence.proteinKmers, evidence.endWhitelist)) {
      candidates.push({ ...match, sequenceWitness: privateBiologicalSequenceMatchWitness(match), privateProvenance: true, biologicalSequence: true, withheld: true });
    }
  }
  // Quoted YAML can encode private text as well as residues (for example
  // with \x, \U or line-continuation escapes), in keys as well as values.
  // Match the parsed scalar and replace its complete value token so the
  // exported YAML stays valid; raw-source residue offsets cannot map escapes.
  if (decodeYaml) for (const body of privacyYamlBodies(value)) {
    let document = parseDocument(body.text, { logLevel: "silent" });
    if (document.errors.length && body.kind === "plasmid") document = parseDocument(yamlParseSource(body.text), { logLevel: "silent" });
    // Mixed callouts can contain valid scalar tokens beside Markdown lists.
    // Screen those ranges without erasing public prose. Fenced children own
    // their tokens; the surrounding callout is not another YAML document.
    if (body.kind === "callout" ? /`{3,}|~{3,}/.test(body.text) : document.errors.length) continue;
    const reserved = new Set<string>();
    const keyTargets = new Set<unknown>();
    const walk = (node: unknown, visit: (node: unknown, key: boolean) => void | boolean, key = false, depth = 0): void => {
      if (depth > 64) return;
      if (visit(node, key) === true) return;
      if (isMap(node)) for (const pair of node.items) { walk(pair.key, visit, true, depth + 1); walk(pair.value, visit, key, depth + 1); }
      else if (isSeq(node)) for (const item of node.items) walk(item, visit, key, depth + 1);
    };
    walk(document.contents, (node, key) => {
      // All scalar values reserve names too: aliases may use them as keys.
      if (isScalar(node)) reserved.add(String(node.value));
      if (key && isAlias(node)) keyTargets.add(node.resolve(document));
    });
    let keyIndex = 0;
    walk(document.contents, (node, key) => {
      if (!isScalar(node) && !(key && (isMap(node) || isSeq(node)))) return;
      const found: typeof candidates = [];
      walk(node, child => {
        if (isScalar(child) && typeof child.value === "string") {
          // Unescaped residues were screened with the original molecule's
          // length and topology. A bare scalar must not invent a junction.
          // A key keeps a private line matched whole (it is marked a
          // sequence match, with no k-mer), so two keys get distinct names.
          const escaped = child.type === "QUOTE_DOUBLE" && child.range && body.text.slice(child.range[0], child.range[1]).includes("\\");
          found.push(...findPrivateTextMatches(child.value, matcher, mode, allowPublicReferences, sourcePath, false)
            .filter(match => !match.biologicalSequence || escaped || !match.sequence && (key || keyTargets.has(node))));
        }
      });
      if (!found.length || !node.range) return;
      const start = body.originalOffset(node.range[0]);
      // Leave the separator and container prefixes before the following key.
      let last = node.range[1];
      while (last > node.range[0] && /\s/.test(body.text[last - 1])) last--;
      const end = body.originalOffset(last, true);
      let replacement = "withheld";
      if (key || keyTargets.has(node)) {
        while (reserved.has(replacement)) replacement = `withheld_${++keyIndex}`;
        reserved.add(replacement);
      }
      // A parsed token owns its raw matches. Otherwise a punctuation match
      // can leave half a quote or append a second omission inside that token.
      for (let index = candidates.length - 1; index >= 0; index--) {
        const prior = candidates[index];
        if (start <= prior.start && prior.end <= end) { found.push(prior); candidates.splice(index, 1); }
      }
      candidates.push({ ...(found.find(match => match.privateProvenance) ?? found[0]), start, end, text: value.slice(start, end), replacement });
      return true; // A withheld complex key owns its children too.
    });
  }
  // Bases a note took from a private note are never offered
  // for Include. A review row that falls on them is listed as withheld.
  const rule = candidates.filter(candidate => candidate.withheld).map(({ start, end }) => [start, end]);
  const listed = rule.length ? candidates.filter(candidate => !candidate.withheld && candidate.biologicalSequence).map(({ start, end }) => [start, end]) : [];
  candidates.sort((left, right) => left.start - right.start
    || Number(right.privateProvenance) - Number(left.privateProvenance)
    || (right.end - right.start) - (left.end - left.start));
  const matches: typeof candidates = [];
  let occupiedUntil = -1;
  for (const candidate of candidates) {
    if (candidate.start < occupiedUntil) {
      // Any protected span can extend beyond an earlier match. Preserve its
      // uncovered suffix, including prose that overlaps a sequence k-mer.
      if (candidate.end <= occupiedUntil) continue;
      candidate.start = occupiedUntil;
      candidate.text = value.slice(candidate.start, candidate.end);
    }
    matches.push(candidate);
    occupiedUntil = candidate.end;
  }
  const over = (ranges: number[][], match: { start: number; end: number }) => ranges.some(([start, end]) => start < match.end && match.start < end);
  if (rule.length) for (const match of matches) if (match.biologicalSequence && over(rule, match)) {
    match.withheld = true;
    if (over(listed, match)) match.listed = true;
  }
  return matches;
}

function dedupePlainTextOccurrences(
  occurrences: NotebookExportPlainTextOccurrence[],
): NotebookExportPlainTextOccurrence[] {
  const seen = new Set<string>();
  return occurrences.filter((occurrence) => {
    const key = `${occurrence.sourcePath}\0${occurrence.fieldPath ?? ""}\0${occurrence.line}\0${occurrence.startColumn ?? ""}\0${occurrence.matchedText.toLocaleLowerCase("en-US")}\0${occurrence.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function authoritativeText(input: PublicNotebookExportProjectionInput, sourcePath: string): string | undefined {
  if (input.bytes == null) return input.content;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(asBytes(input.bytes));
  } catch (error) {
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: ${sourcePath} is not valid UTF-8, so its privacy projection cannot be verified (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
}

function hasRestrictedArtifactEntries(
  frontmatter: Record<string, unknown>,
  requireIdentity: boolean,
  privateReferences: readonly NotebookExportPrivateReference[] = [],
  sourcePath?: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  let found = false;
  for (const value of [frontmatter.artifacts, frontmatter["molbio-artifacts"]]) {
    const entries = Array.isArray(value)
      ? value
      : value && typeof value === "object"
        ? [value]
        : [];
    for (const entry of entries) {
      if (!isRestrictedArtifactEntry(entry, privateReferences, sourcePath, resolveLinkpath)) continue;
      found = true;
      if (requireIdentity && !artifactIdentity(entry as Record<string, unknown>)) {
        throw new Error("restricted artifact metadata has no path, filename, name, label, or id");
      }
    }
  }
  return found;
}

function isRestrictedArtifactEntry(
  value: unknown,
  privateReferences: readonly NotebookExportPrivateReference[] = [],
  sourcePath?: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const artifact = value as Record<string, unknown>;
  return isResearchFrontmatterPrivate(artifact)
    || Boolean(artifactIdentity(artifact) && matchesPrivateReference(artifactIdentity(artifact), privateReferences, sourcePath, resolveLinkpath));
}

function artifactIdentity(value: Record<string, unknown>): string {
  for (const key of ["path", "href", "filename", "name", "label", "id"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function assertStructuredReportArtifactsPublic(
  source: string,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (!/^##[ \t]+Structured report[ \t]*$/im.test(source)) return;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (!/^##[ \t]+Structured report[ \t]*$/i.test(lines[index])) continue;
    const section: string[] = [];
    for (index += 1; index < lines.length && !/^##[ \t]+/.test(lines[index]); index++) section.push(lines[index]);
    index--;
    const fence = jsonFenceBodies(section.join("\n"))[0];
    let report: unknown;
    try {
      if (!fence?.closed) throw new Error("missing closed JSON fence");
      report = JSON.parse(fence.body);
      if (!report || typeof report !== "object" || Array.isArray(report)) throw new Error("invalid report object");
    } catch {
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath,
        `Public export blocked: structured report in ${sourcePath} cannot be reviewed safely. Repair the report and refresh the export.`,
      );
    }
    const artifacts = (report as Record<string, unknown>).artifacts;
    if (artifacts === undefined) {
      assertStructuredValuePublic(report, sourcePath, privateReferences, 0, "", resolveLinkpath);
      continue;
    }
    if (!Array.isArray(artifacts) || artifacts.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath,
        `Public export blocked: structured artifacts in ${sourcePath} cannot be reviewed safely. Repair the report and refresh the export.`,
      );
    }
    for (const artifact of artifacts) {
      if (!isRestrictedArtifactEntry(artifact, privateReferences, sourcePath, resolveLinkpath)) continue;
      const target = artifactIdentity(artifact as Record<string, unknown>);
      if (target && matchesPrivateReference(target, privateReferences, sourcePath, resolveLinkpath)) {
        throw privateReferenceError(sourcePath, target);
      }
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath,
        `Public export blocked: structured report in ${sourcePath} contains a restricted artifact. Remove the report from public scope or create a separately reviewed public record.`,
        target || undefined,
      );
    }
    assertStructuredValuePublic(report, sourcePath, privateReferences, 0, "", resolveLinkpath);
  }
}

const CLONING_PROVENANCE_START = "<!-- molbio:cloning-provenance:start -->";
const CLONING_PROVENANCE_END = "<!-- molbio:cloning-provenance:end -->";

/** Strip validated internal evidence only after all privacy checks have read it. */
export function stripCloningProvenanceBlocks(source: string): string {
  const block = /(^|\r?\n)<!-- molbio:cloning-provenance:start -->[\s\S]*?<!-- molbio:cloning-provenance:end -->(?:\r?\n|$)/g;
  const markers = maskFencedCode(source);
  let output = source;
  for (const match of [...markers.matchAll(block)].reverse()) {
    output = output.slice(0, match.index) + match[1] + output.slice(match.index + match[0].length);
  }
  return output;
}

function assertCloningProvenancePublic(
  source: string,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (!source.includes(CLONING_PROVENANCE_START) && !source.includes(CLONING_PROVENANCE_END)) return;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const markerLines = maskFencedCode(source).replace(/\r\n?/g, "\n").split("\n");
  let foundStart = false;
  let openStart = -1;
  for (let index = 0; index < lines.length; index++) {
    if (markerLines[index] === CLONING_PROVENANCE_START) {
      if (openStart >= 0) throw malformedCloningProvenanceError(sourcePath);
      foundStart = true;
      openStart = index;
      continue;
    }
    if (markerLines[index] !== CLONING_PROVENANCE_END) continue;
    if (openStart < 0) throw malformedCloningProvenanceError(sourcePath);
    const section = lines.slice(openStart + 1, index).join("\n");
    const fences = jsonFenceBodies(section, "molbio-cloning");
    if (fences.length !== 1 || !fences[0].closed) throw malformedCloningProvenanceError(sourcePath);
    let envelope: unknown;
    try {
      envelope = JSON.parse(fences[0].body);
    } catch {
      throw malformedCloningProvenanceError(sourcePath);
    }
    if (!isRecord(envelope) || envelope.version !== 1 || !isRecord(envelope.metadata)) {
      throw malformedCloningProvenanceError(sourcePath);
    }
    const digest = envelope.metadata["molbio-digest-fragment"];
    if (isRecord(digest) && isRecord(digest.source) && typeof digest.source.path === "string"
      && matchesPrivateReference(digest.source.path, privateReferences, sourcePath, resolveLinkpath)) {
      throw new NotebookExportPrivacyError("private-reference", sourcePath,
        `Public export blocked: saved digest ends in ${sourcePath} refer to a private source; review the source before sharing this fragment.`, digest.source.path);
    }
    assertStructuredValuePublic(envelope.metadata, sourcePath, privateReferences, 0, "", resolveLinkpath);
    openStart = -1;
  }
  if (openStart >= 0 || (!foundStart && markerLines.includes(CLONING_PROVENANCE_END))) throw malformedCloningProvenanceError(sourcePath);
}

function assertStructuredValuePublic(
  value: unknown,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  depth = 0,
  identityField = "",
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (depth > 32) throw unsafeStructuredEvidenceError(sourcePath);
  if (typeof value === "string") {
    const target = privateReferenceTarget(
      value,
      privateReferences,
      sourcePath,
      resolveLinkpath,
      isStructuredReferenceField(identityField),
    );
    if (target) throw privateReferenceError(sourcePath, target);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertStructuredValuePublic(item, sourcePath, privateReferences, depth + 1, identityField, resolveLinkpath);
    }
    return;
  }
  if (!isRecord(value)) return;
  if (isResearchFrontmatterPrivate(value)) {
    const target = artifactIdentity(value);
    const matched = target && privateReferenceTarget(target, privateReferences, sourcePath, resolveLinkpath, true);
    if (matched) throw privateReferenceError(sourcePath, matched);
    throw new NotebookExportPrivacyError(
      "unsafe-public-projection",
      sourcePath,
      `Public export blocked: structured evidence in ${sourcePath} contains private metadata. Create a separately reviewed public record before sharing.`,
      target || undefined,
    );
  }
  if (isNativeRecord(value)) assertNativeRecordPublic(value, sourcePath, privateReferences, depth, resolveLinkpath);
  for (const [key, child] of Object.entries(value)) {
    assertStructuredValuePublic(child, sourcePath, privateReferences, depth + 1, key, resolveLinkpath);
  }
}

function isStructuredReferenceField(field: string): boolean {
  const key = field.toLowerCase().replace(/[\s_-]+/g, "");
  return REFERENCE_FIELD_KEYS.has(key)
    || key === "id" || key.endsWith("id") || key === "href" || key === "filename"
    || key.endsWith("path") || key.endsWith("paths") || key === "sourcenotename";
}

const REFERENCE_FIELD_KEYS = new Set([
  ...Object.entries(KEYS_BY_KIND)
    .filter(([kind]) => kind !== "operation" && kind !== "kind")
    .flatMap(([, keys]) => keys)
    .map(normalizeReferenceField),
  ...[
    "source-note", "sourceNote", "source-plasmid", "sourcePlasmid", "source-part", "sourcePart",
    "source-links", "sourceLinks", "source-url", "sourceUrl", "import_source_path",
    "molbio_source_note", "molbio_source_plasmid", "molbio_source_part", "molbio_source_links", "molbio_source_url",
  ].map(normalizeReferenceField),
  "links",
  "target",
  "path",
  "href",
  "filename",
  "source",
  "sourcepath",
  "project",
  "experiment",
  "result",
]);

function malformedCloningProvenanceError(sourcePath: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "unsafe-public-projection",
    sourcePath,
    `Public export blocked: cloning provenance in ${sourcePath} cannot be reviewed safely. Repair the provenance block or remove the note from public scope.`,
  );
}

function unsafeStructuredEvidenceError(sourcePath: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "unsafe-public-projection",
    sourcePath,
    `Public export blocked: structured evidence in ${sourcePath} exceeds the supported nesting depth and cannot be reviewed safely.`,
  );
}

const REVIEW_SOURCE_PREFIXES = ["molbio-verification-", "molbio-msa-review-"] as const;
const REVIEW_SOURCE_KEYS: ReadonlySet<string> = new Set(REVIEW_SOURCE_FIELDS);

function assertReviewedSourceEvidencePublic(
  source: string,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
  captured = parseSourceFrontmatter(source),
): void {
  const check = (path: string) => assertReviewSourceIsIncluded(path, sourcePath, privateReferences, resolveLinkpath);
  const fm = captured.frontmatter;
  if (fm) {
    const trace = fm["molbio-verification-trace"];
    if (trace != null && typeof trace !== "string") throw malformedReviewEvidenceError(sourcePath);
    let hasReview = false;
    for (const key of Object.keys(fm)) {
      if (!key.startsWith("molbio-msa-review-")) continue;
      hasReview = true;
      if (/^molbio-msa-review-block-.*-(?:reference-path|reviewed-sources|source-.*)$/.test(key)
        && !/^molbio-msa-review-block-[1-9]\d*-/.test(key)) throw malformedReviewEvidenceError(sourcePath);
      if (/^molbio-msa-review-block-\d+-reference-path$/.test(key)) {
        const reference = fm[key];
        if (typeof reference !== "string" || !reference.trim()) throw malformedReviewEvidenceError(sourcePath);
        check(reference);
      }
    }
    if (hasReview) {
      for (const key of KEYS_BY_KIND["built-against"]) {
        const value = fm[key];
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item == null) continue;
          if (typeof item !== "string") throw malformedReviewEvidenceError(sourcePath);
          check(item);
        }
      }
    }
  }
  visitNotebookExportReviewedSources(source, sourcePath, check, captured, "public");
}

export function visitNotebookExportReviewedSources(
  source: string,
  sourcePath: string,
  visit: (path: string, kind: "text" | "binary", revision?: string, size?: number) => void,
  captured = parseSourceFrontmatter(source),
  scope: "index" | "public" = "index",
): void {
  if (captured.present && !captured.frontmatter) {
    // The public projection reports the general frontmatter error separately.
    return;
  }
  const frontmatter = captured.frontmatter;
  if (frontmatter) {
    const trace = frontmatter["molbio-verification-trace"];
    if (typeof trace === "string" && trace.trim()) visit(trace, "binary");
    const blockPrefixes = Object.keys(frontmatter).flatMap(key => /^molbio-msa-review-block-\d+-/.exec(key)?.[0] ?? []);
    for (const prefix of new Set([...REVIEW_SOURCE_PREFIXES, ...blockPrefixes])) {
      assertFlatOrLegacyReviewSources(frontmatter, prefix, sourcePath, visit, scope);
    }
    for (const key of MSA_VERIFICATION_SNAPSHOT_KEYS) {
      const snapshot = frontmatter[key];
      if (snapshot == null) continue;
      if (typeof snapshot === "string" && key === "molbio-msa-verification-snapshot"
        && /^\d+ reads?$/i.test(snapshot.trim())) continue;
      if (!isRecord(snapshot)) throw malformedReviewEvidenceError(sourcePath);
      // An index can use the first recognized spelling. A public copy includes every spelling.
      const records = [snapshot["reviewed-sources"], snapshot.reviewedSources, snapshot.reviewed_sources];
      for (const value of records) {
        if (value == null) continue;
        assertReviewSourceRecords(value, sourcePath, visit, scope);
        if (scope === "index") break;
      }
    }
  }
  assertReviewSourceBodyPublic(source, sourcePath, visit);
}

function assertFlatOrLegacyReviewSources(
  frontmatter: Record<string, unknown>,
  prefix: string,
  sourcePath: string,
  visit: (path: string, kind: "text" | "binary", revision?: string, size?: number) => void,
  scope: "index" | "public",
): void {
  const countKey = `${prefix}reviewed-sources`;
  const raw = frontmatter[countKey];
  const sourcePrefix = prefix + "source-";
  const indexed = new Set<number>();
  for (const key of Object.keys(frontmatter)) {
    if (!key.startsWith(sourcePrefix)) continue;
    // An alias such as source-01-path must not hide a second value behind source-1-path.
    const match = /^(\d+)-(.+)$/.exec(key.slice(sourcePrefix.length));
    if (!match || !REVIEW_SOURCE_KEYS.has(match[2])) throw malformedReviewEvidenceError(sourcePath);
    if (scope === "public" && match[1].startsWith("0")) throw malformedReviewEvidenceError(sourcePath);
    indexed.add(Number(match[1]));
  }
  if (Array.isArray(raw)) {
    if (indexed.size > 0) throw malformedReviewEvidenceError(sourcePath);
    assertReviewSourceRecords(raw, sourcePath, visit, scope);
    return;
  }
  if (raw === undefined) {
    if (indexed.size > 0) throw malformedReviewEvidenceError(sourcePath);
    return;
  }
  if (!Number.isSafeInteger(raw) || (raw as number) < 0) throw malformedReviewEvidenceError(sourcePath);
  const count = raw as number;
  if (indexed.size !== count || [...indexed].some(index => index < 1 || index > count)) {
    throw malformedReviewEvidenceError(sourcePath);
  }
  for (let index = 1; index <= count; index++) {
    const record = Object.fromEntries(REVIEW_SOURCE_FIELDS.map((field) => [
      field,
      frontmatter[`${prefix}source-${index}-${field}`],
    ]));
    if (!isReviewSourceRecord(record)) throw malformedReviewEvidenceError(sourcePath);
    visit(record.path, record.kind, record.revision, record.size);
  }
}

function assertReviewSourceRecords(
  value: unknown,
  sourcePath: string,
  visit: (path: string, kind: "text" | "binary", revision?: string, size?: number) => void,
  scope: "index" | "public",
): void {
  if (!Array.isArray(value)) throw malformedReviewEvidenceError(sourcePath);
  for (const raw of value) {
    if (!isReviewSourceRecord(raw)) throw malformedReviewEvidenceError(sourcePath);
    if (scope === "public" && Object.keys(raw).some(key => !REVIEW_SOURCE_KEYS.has(key))) {
      throw malformedReviewEvidenceError(sourcePath);
    }
    visit(raw.path, raw.kind, raw.revision, raw.size);
  }
}

interface ReviewedSourceFact {
  path: string;
  kind: "text" | "binary";
  revision: string;
  mtime: number;
  size: number;
}

function isReviewSourceRecord(value: unknown): value is ReviewedSourceFact {
  if (!isRecord(value)) return false;
  return typeof value.path === "string" && value.path.trim().length > 0
    && (value.kind === "text" || value.kind === "binary")
    && isVaultRevision(value.revision)
    && (value.signalFingerprint === undefined || (value.kind === "binary" && isVaultRevision(value.signalFingerprint)))
    && (value.untrusted === undefined || (value.kind === "binary" && typeof value.untrusted === "boolean"))
    && (value.participation === undefined || (typeof value.participation === "string"
      && /^(evidence|outside-span|weak|unaligned|ambiguous|hidden|non-evidence|duplicate)$/.test(value.participation)))
    && (value.placementLabel === undefined || (typeof value.placementLabel === "string"
      && /^Ambiguous placement( · competing locus \d+\.\.\d+ \((?:− reverse|\+ forward)\))?$/.test(value.placementLabel)))
    && [value.alignedIdentity, value.coverage].every(v => v === undefined || (typeof v === "number" && v >= 0 && v <= 100))
    && typeof value.mtime === "number" && Number.isFinite(value.mtime)
    && Number.isSafeInteger(value.size) && (value.size as number) >= 0;
}

function assertReviewSourceIsIncluded(
  path: string,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (portableSourcePathReason(path)
    || (path.includes("[") && extractNotebookReferenceTargets(path).some(target => portableSourcePathReason(target)))) {
    throw malformedReviewEvidenceError(sourcePath);
  }
  const target = privateReferenceTarget(path, privateReferences, sourcePath, resolveLinkpath, true);
  if (target) throw privateReferenceError(sourcePath, target);
}

function assertReviewSourceBodyPublic(
  source: string,
  sourcePath: string,
  visit: (path: string, kind: "text" | "binary", revision?: string, size?: number) => void,
): void {
  if (!source.includes("### Reviewed Sanger evidence") && !source.includes("### Reviewed alignment")) return;
  const frontmatterMatch = source.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  const body = maskFencedCode(source.slice(frontmatterMatch?.[0].length ?? 0)).replace(/\r\n?/g, "\n");
  const lines = body.split("\n");
  const headings = new Set(["### Reviewed Sanger evidence", "### Reviewed alignment"]);
  for (let index = 0; index < lines.length; index++) {
    if (!headings.has(lines[index].trim())) continue;
    const section: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      if (/^#{1,3}[ \t]+/.test(lines[cursor])
        || /^<!-- molbio:(?:plasmid-review|msa-review):end -->$/.test(lines[cursor].trim())) break;
      section.push(lines[cursor]);
    }
    const declaredLine = section.find((line) => /Reviewed sources:/i.test(line));
    const declared = declaredLine?.match(/^\s*-\s*Reviewed sources:\s*(\d+)\.\s*$/i);
    if (declaredLine && !declared) throw malformedReviewEvidenceError(sourcePath);
    const count = declared ? Number(declared[1]) : undefined;
    const sourceLines = section.filter((line) => /^\s{2,}-\s+/.test(line));
    const records = sourceLines.map(parseReviewSourceBodyLine);
    if (records.some((record) => record == null) || (count !== undefined && records.length !== count)) {
      throw malformedReviewEvidenceError(sourcePath);
    }
    // Body-only evidence records a revision without a byte size.
    for (const record of records) {
      if (record) visit(record.path, record.kind, record.revision);
    }
    index += section.length;
  }
}

function parseReviewSourceBodyLine(line: string): { path: string; revision: string; kind: "text" | "binary" } | null {
  const match = line.match(/^\s{2,}-\s+("(?:\\.|[^"\\])*")\s+\((text|binary);\s+revision\s+([^\s)]+)\)\.\s*$/);
  if (!match || !isVaultRevision(match[3])) return null;
  try {
    const path: unknown = JSON.parse(match[1]);
    return typeof path === "string" && path.trim() ? { path, revision: match[3], kind: match[2] as "text" | "binary" } : null;
  } catch {
    return null;
  }
}

function malformedReviewEvidenceError(sourcePath: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "unsafe-public-projection",
    sourcePath,
    `Public export blocked: reviewed source evidence in ${sourcePath} cannot be verified safely. Repair the evidence or remove the note from public scope.`,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertNativeHistoricalSourcesPublic(
  source: string,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  depth: number,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (depth > 12) throw malformedNativeSourcesError(sourcePath);
  const containsNativeRecordMarker = source.includes("native-cloning-operation");
  if (!containsNativeRecordMarker) return;
  if (source.trimStart().startsWith("{")) {
    let bare: unknown;
    try {
      bare = JSON.parse(source);
    } catch {
      if (/"kind"\s*:\s*"native-cloning-operation"/.test(source)) throw malformedNativeSourcesError(sourcePath);
      bare = undefined;
    }
    assertNativeRecordPublic(bare, sourcePath, privateReferences, depth, resolveLinkpath);
  }
  for (const { body, closed } of jsonFenceBodies(source)) {
    let record: unknown;
    try {
      record = JSON.parse(body);
    } catch {
      if (!/"kind"\s*:\s*"native-cloning-operation"/.test(body)) continue;
      throw malformedNativeSourcesError(sourcePath);
    }
    if (isNativeRecord(record) && !closed) throw malformedNativeSourcesError(sourcePath);
    assertNativeRecordPublic(record, sourcePath, privateReferences, depth, resolveLinkpath);
  }
}

function isNativeRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).kind === "native-cloning-operation");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertNativeRecordPublic(
  record: unknown,
  sourcePath: string,
  privateReferences: readonly NotebookExportPrivateReference[],
  depth: number,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): void {
  if (!isNativeRecord(record)) return;
  const sources = record.sources;
  if (!Array.isArray(sources)) throw malformedNativeSourcesError(sourcePath);
  for (const value of sources) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw malformedNativeSourcesError(sourcePath);
      const historical = value as Record<string, unknown>;
      if (historical.path !== undefined && typeof historical.path !== "string") throw malformedNativeSourcesError(sourcePath);
      if (historical.source !== undefined && typeof historical.source !== "string") throw malformedNativeSourcesError(sourcePath);
      const historicalPath = typeof historical.path === "string" ? historical.path.trim() : "";
      if (historicalPath && matchesPrivateReference(historicalPath, privateReferences, sourcePath, resolveLinkpath)) {
        throw privateHistoricalSourceError(sourcePath, historicalPath);
      }
      if (historical.detached === true && historical.source === undefined && historical.path === undefined) continue;
      if (typeof historical.source !== "string" || (!historicalPath && historical.detached !== true)) {
        throw malformedNativeSourcesError(sourcePath);
      }
      const historicalSource = historical.source;
      for (const target of markdownReferenceTargetsOutsideFences(historicalSource)) {
        if (matchesPrivateReference(target, privateReferences, historicalPath || sourcePath, resolveLinkpath)) {
          throw privateHistoricalSourceError(sourcePath, target);
        }
      }
      const captured = parseSourceFrontmatter(historicalSource);
      if (captured.present && !captured.frontmatter) {
        throw new NotebookExportPrivacyError(
          "malformed-native-evidence",
          sourcePath,
          `Historical source frontmatter is malformed in ${sourcePath}; recreate the result.`,
          historicalPath || undefined,
        );
      }
      if (hasInlinePrivateTagInMarkdown(historicalSource) || (captured.frontmatter && (
        isResearchFrontmatterPrivate(captured.frontmatter)
        || hasRestrictedArtifactEntries(captured.frontmatter, false, privateReferences, historicalPath || sourcePath, resolveLinkpath)
      ))) {
        throw privateHistoricalSourceError(sourcePath, historicalPath || "embedded historical source");
      }
      const nestedTarget = captured.frontmatter
        ? structuredPrivateReference(captured.frontmatter, privateReferences, historicalPath || sourcePath, resolveLinkpath)
        : undefined;
      if (nestedTarget) throw privateHistoricalSourceError(sourcePath, nestedTarget);
      const historicalSourcePath = historicalPath || sourcePath;
      assertStructuredReportArtifactsPublic(historicalSource, historicalSourcePath, privateReferences, resolveLinkpath);
      assertCloningProvenancePublic(historicalSource, historicalSourcePath, privateReferences, resolveLinkpath);
      assertReviewedSourceEvidencePublic(historicalSource, historicalSourcePath, privateReferences, resolveLinkpath);
      assertNativeHistoricalSourcesPublic(historicalSource, historicalSourcePath, privateReferences, depth + 1, resolveLinkpath);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "sources") continue;
    assertStructuredValuePublic(value, sourcePath, privateReferences, depth + 1, key, resolveLinkpath);
  }
}

function malformedNativeSourcesError(sourcePath: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "malformed-native-evidence",
    sourcePath,
    `Native evidence has an unreadable sources list in ${sourcePath}; recreate the result.`,
  );
}

function privateHistoricalSourceError(sourcePath: string, target: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "private-historical-source",
    sourcePath,
    `${sourcePath} includes private historical source ${target}; remove this result before sharing.`,
    target,
  );
}

function privateReferenceError(sourcePath: string, target: string): NotebookExportPrivacyError {
  return new NotebookExportPrivacyError(
    "private-reference",
    sourcePath,
    `Public export blocked: ${sourcePath} retains a reference to excluded private note or artifact ${target}. Remove the link, unmark ${target} as private, or share from the Share dialog with Export without this link.`,
    target,
  );
}

export function matchesPrivateReference(
  target: string,
  references: readonly NotebookExportPrivateReference[],
  sourcePath?: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
): boolean {
  return Boolean(privateReferenceTarget(target, references, sourcePath, resolveLinkpath, true));
}

function privateReferenceTarget(
  value: string,
  references: readonly NotebookExportPrivateReference[],
  sourcePath: string | undefined,
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  includeAliases: boolean,
): string | undefined {
  if (references.length === 0 || !value.trim()) return undefined;
  // Most generated metadata strings are plain labels or paths. Resolve those
  // directly before invoking the Markdown/URI parsers, which keeps large
  // report collections linear without weakening exact-name reference checks.
  if (!value.includes("[") && !/obsidian:\/\//i.test(value)) {
    const direct = value.trim();
    if (matchesReferenceIdentity(direct, references, sourcePath, includeAliases)) return direct;
    if (!resolveLinkpath || isExternalLinkpath(direct)) return undefined;
    try {
      const resolved = resolveLinkpath(direct, sourcePath ?? "");
      if (resolved && matchesReferenceIdentity(resolved, references, sourcePath, false)) return direct;
    } catch {
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath ?? "public note",
        `Public export blocked: Obsidian could not resolve a reference in ${sourcePath ?? "public note"}, so its privacy cannot be verified safely. Refresh the export after the vault index is ready.`,
        direct,
      );
    }
    return undefined;
  }
  for (const target of extractNotebookReferenceTargets(value)) {
    if (matchesReferenceIdentity(target, references, sourcePath, includeAliases)) return target;
    if (!resolveLinkpath || isExternalLinkpath(target)) continue;
    let resolvedPath: string | undefined;
    try {
      resolvedPath = resolveLinkpath(target, sourcePath ?? "");
    } catch {
      throw new NotebookExportPrivacyError(
        "unsafe-public-projection",
        sourcePath ?? "public note",
        `Public export blocked: Obsidian could not resolve a reference in ${sourcePath ?? "public note"}, so its privacy cannot be verified safely. Refresh the export after the vault index is ready.`,
        target,
      );
    }
    if (resolvedPath && matchesReferenceIdentity(resolvedPath, references, sourcePath, false)) return target;
  }
  return undefined;
}

function matchesReferenceIdentity(
  target: string,
  references: readonly NotebookExportPrivateReference[],
  sourcePath: string | undefined,
  includeAliases: boolean,
): boolean {
  const keys = referenceKeys(target, sourcePath);
  if (!keys.length) return false;
  const matcher = privateReferenceMatcher(references);
  const identities = includeAliases ? matcher.identities : matcher.paths;
  return keys.some((key) => identities.has(key));
}

/** One parser for Obsidian, Markdown, and plain relationship values. */
function extractNotebookReferenceTargets(value: string, includeBare = true): string[] {
  const targets: string[] = [];
  for (const match of value.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
    const target = normalizeLinkpath(wikiLinkTarget(match[1]));
    if (target) targets.push(target);
  }
  targets.push(...markdownInlineDestinations(value));
  targets.push(...markdownReferenceDefinitionTargets(value));
  targets.push(...obsidianUriFileTargets(value));
  if (targets.length === 0 && includeBare) {
    const bare = normalizeLinkpath(value);
    if (bare) targets.push(bare);
  }
  return [...new Set(targets)];
}

function wikiLinkTarget(value: string): string {
  const escapedAliasAt = value.indexOf("\\|");
  const aliasAt = value.search(/(?<!\\)\|/);
  const separators = [escapedAliasAt, aliasAt].filter((index) => index >= 0);
  const firstSeparator = separators.length ? Math.min(...separators) : -1;
  return firstSeparator < 0 ? value : value.slice(0, firstSeparator);
}

function markdownInlineDestinations(value: string): string[] {
  const targets: string[] = [];
  const opener = /!?\[[^\]]*\]\(/g;
  for (let match = opener.exec(value); match; match = opener.exec(value)) {
    let cursor = opener.lastIndex;
    while (/\s/.test(value[cursor] ?? "")) cursor++;
    let destination = "";
    if (value[cursor] === "<") {
      cursor++;
      while (cursor < value.length) {
        if (value[cursor] === "\\" && cursor + 1 < value.length) {
          destination += value[cursor + 1];
          cursor += 2;
          continue;
        }
        if (value[cursor] === ">") break;
        destination += value[cursor++];
      }
      if (value[cursor] !== ">") continue;
    } else {
      let depth = 0;
      while (cursor < value.length) {
        const char = value[cursor];
        if (char === "\\" && cursor + 1 < value.length) {
          destination += value[cursor + 1];
          cursor += 2;
          continue;
        }
        if (char === "(" ) {
          depth++;
          destination += char;
          cursor++;
          continue;
        }
        if (char === ")") {
          if (depth === 0) break;
          depth--;
          destination += char;
          cursor++;
          continue;
        }
        if (/\s/.test(char) && depth === 0) break;
        destination += char;
        cursor++;
      }
    }
    const target = normalizeLinkpath(destination);
    if (target) targets.push(target);
  }
  return targets;
}

function markdownReferenceDefinitionTargets(value: string): string[] {
  const targets: string[] = [];
  for (const line of value.replace(/\r\n?/g, "\n").split("\n")) {
    const definition = line.match(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*/);
    if (!definition) continue;
    let destination = line.slice(definition[0].length).trimStart();
    if (destination.startsWith("<")) {
      const close = destination.indexOf(">", 1);
      if (close < 0) continue;
      destination = destination.slice(1, close);
    } else {
      let depth = 0;
      let end = destination.length;
      for (let index = 0; index < destination.length; index++) {
        const char = destination[index];
        if (char === "\\") { index++; continue; }
        if (char === "(") depth++;
        else if (char === ")") {
          if (depth === 0) { end = index; break; }
          depth--;
        } else if (/\s/.test(char) && depth === 0) { end = index; break; }
      }
      destination = destination.slice(0, end);
    }
    const target = normalizeLinkpath(destination);
    if (target) targets.push(target);
  }
  return targets;
}

function obsidianUriFileTargets(value: string): string[] {
  const targets: string[] = [];
  for (const match of value.matchAll(/<?obsidian:\/\/open\?[^\s<>"'`]+>?/gi)) {
    const raw = match[0].replace(/^</, "").replace(/>$/, "").replace(/&amp;/gi, "&").replace(/[.,;!?]+$/, "");
    let depth = 0, end = 0;
    for (; end < raw.length; end++) {
      if (raw[end] === "(") depth++;
      else if (raw[end] === ")" && --depth < 0) break;
    }
    const target = normalizeLinkpath(raw.slice(0, end));
    if (target) targets.push(target);
  }
  return targets;
}

interface PrivateReferenceMatcher {
  paths: Set<string>;
  identities: Set<string>;
}

const privateReferenceMatchers = new WeakMap<object, PrivateReferenceMatcher>();

function privateReferenceMatcher(references: readonly NotebookExportPrivateReference[]): PrivateReferenceMatcher {
  const cached = privateReferenceMatchers.get(references);
  if (cached) return cached;
  const paths = new Set<string>();
  const identities = new Set<string>();
  for (const reference of references) {
    const path = normalizeIdentityPath(reference.path);
    for (const key of [path, stripMarkdownExtension(path), basename(path), stripMarkdownExtension(basename(path))]) {
      const normalized = referenceKey(key);
      if (normalized) paths.add(normalized);
      if (normalized) identities.add(normalized);
    }
    for (const key of [reference.id, reference.title, ...(reference.aliases ?? [])]) {
      const normalized = referenceKey(key ?? "");
      if (normalized) identities.add(normalized);
    }
  }
  const matcher = { paths, identities };
  privateReferenceMatchers.set(references, matcher);
  return matcher;
}

function normalizeIdentityPath(value: string): string {
  return normalizePathSegments(normalizeLinkpath(value));
}

function normalizePathSegments(value: string): string {
  const absolute = value.startsWith("/");
  const parts: string[] = [];
  for (const part of value.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (part !== ".." || !absolute) parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}

function markdownReferenceTargetsOutsideFences(source: string): string[] {
  if (!source.includes("[[") && !source.includes("](")
    && !/^\s{0,3}\[[^\]]+\]:/m.test(source) && !/obsidian:\/\//i.test(source)) return [];
  const targets: string[] = [];
  for (const chunk of markdownChunksOutsideFences(source)) {
    targets.push(...extractNotebookReferenceTargets(chunk, false));
  }
  return [...new Set(targets)];
}

function jsonFenceBodies(source: string, language = "json"): Array<{ body: string; closed: boolean }> {
  const bodies: Array<{ body: string; closed: boolean }> = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const opening = lines[index].match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]+)(?:[ \t]+.*)?$/);
    if (!opening || opening[2].toLowerCase() !== language.toLowerCase()) continue;
    const marker = opening[1][0];
    const minimum = opening[1].length;
    const body: string[] = [];
    let closed = false;
    for (index += 1; index < lines.length; index++) {
      if (new RegExp(`^[ \\t]{0,3}${marker === "`" ? "`" : "~"}{${minimum},}[ \\t]*$`).test(lines[index])) {
        closed = true;
        break;
      }
      body.push(lines[index]);
    }
    bodies.push({ body: body.join("\n"), closed });
  }
  return bodies;
}

function markdownChunksOutsideFences(source: string): string[] {
  const chunks: string[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let plain: string[] = [];
  let fence: { marker: string; minimum: number } | null = null;
  for (const line of lines) {
    if (!fence) {
      const opening = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
      if (!opening) {
        plain.push(line);
        continue;
      }
      if (plain.length) chunks.push(plain.join("\n"));
      plain = [];
      fence = { marker: opening[1][0], minimum: opening[1].length };
      continue;
    }
    const marker = fence.marker === "`" ? "`" : "~";
    if (new RegExp(`^[ \\t]{0,3}${marker}{${fence.minimum},}[ \\t]*$`).test(line)) fence = null;
  }
  if (plain.length) chunks.push(plain.join("\n"));
  return chunks;
}

function referenceKey(value: string): string {
  return normalizePathSegments(normalizeLinkpath(value))
    .replace(/^\.\//, "")
    .replace(/\\/g, "/")
    .normalize("NFC")
    .toLocaleLowerCase("en-US");
}

function normalizeLinkpath(value: string): string {
  let normalized = value.trim().replace(/^<|>$/g, "");
  if (normalized.startsWith("[[") && normalized.endsWith("]]")) {
    normalized = normalized.slice(2, -2).split("|", 1)[0];
  }
  if (/^obsidian:\/\/open\?/i.test(normalized)) {
    try { normalized = new URL(normalized.replace(/&amp;/gi, "&")).searchParams.get("file") ?? normalized; }
    catch { /* Keep malformed URI text for the direct-text checks. */ }
  }
  normalized = decodeReference(normalized.trim());
  const fragmentIndexes = [normalized.indexOf("#"), normalized.indexOf("^")].filter((index) => index >= 0);
  const fragmentAt = fragmentIndexes.length ? Math.min(...fragmentIndexes) : -1;
  if (fragmentAt >= 0) normalized = normalized.slice(0, fragmentAt);
  return normalized.trim().replace(/\\([\\|()[\]{}<>])/g, "$1").replace(/\\/g, "/");
}

function normalizeReferenceField(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, "");
}

function isExternalLinkpath(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);
}

function decodeReference(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function referenceKeys(value: string, sourcePath?: string): string[] {
  const direct = referenceKey(value);
  if (!direct) return [];
  const keys = [direct];
  if (sourcePath && /^(?:\.\.\/|\.\/)/.test(direct)) {
    const base = referenceKey(sourcePath).split("/").slice(0, -1);
    for (const part of direct.split("/")) {
      if (part === ".") continue;
      if (part === "..") base.pop();
      else base.push(part);
    }
    keys.push(base.join("/"));
  }
  return [...new Set(keys)];
}

function structuredPrivateReference(
  frontmatter: Record<string, unknown>,
  references: readonly NotebookExportPrivateReference[],
  sourcePath: string,
  resolveLinkpath?: NotebookExportLinkpathResolver,
  /** A note's own plain `name:` or `title:` names that note, not a link. */
  ownName = false,
): string | undefined {
  const visit = (value: unknown, field: string, depth: number): string | undefined => {
    if (depth > 32) throw unsafeStructuredEvidenceError(sourcePath);
    if (typeof value === "string") {
      return privateReferenceTarget(value, references, sourcePath, resolveLinkpath, isStructuredReferenceField(field));
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        const target = visit(child, field, depth + 1);
        if (target) return target;
      }
      return undefined;
    }
    if (!isRecord(value)) return undefined;
    for (const [key, child] of Object.entries(value)) {
      if (depth === 0 && (key === "artifacts" || key === "molbio-artifacts")) continue;
      const target = visit(child, key, depth + 1);
      if (target) return target;
    }
    return undefined;
  };
  for (const [key, value] of Object.entries(frontmatter)) {
    if (key === "artifacts" || key === "molbio-artifacts") continue;
    if (ownName && (key === "name" || key === "title") && typeof value === "string" && !/\[|\]\(|obsidian:\/\//i.test(value)) continue;
    const target = visit(value, key, 0);
    if (target) return target;
  }
  return undefined;
}

function stripMarkdownExtension(value: string): string {
  return value.replace(/\.md$/i, "");
}

function basename(value: string): string {
  return value.replace(/\\/g, "/").split("/").pop() ?? value;
}

function cleanDisplayPath(value: string): string {
  return value.trim() || "public note";
}

function asBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function copyBytes(value: ArrayBuffer | Uint8Array | undefined): Uint8Array | undefined {
  return value == null ? undefined : asBytes(value).slice();
}

function bytesContainAscii(bytes: Uint8Array, needle: string): boolean {
  if (bytes.length < needle.length) return false;
  for (let start = 0; start <= bytes.length - needle.length; start++) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (bytes[start + offset] !== needle.charCodeAt(offset)) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}
