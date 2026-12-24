import { parseDocument } from "./plasmid/yaml-browser";
import { extractWorkbenchMsaBlockSlices } from "./view/molecular-workbench-msa-block-parser";
import { directVerificationNeedsReview } from "./notebook-bases-metadata";
import { maskFencedCode as sharedMaskFencedCode } from "../addons/gbrain/src/genbank-archive-privacy.mjs";
import type { App, TAbstractFile, TFile } from "obsidian";
import { sangerScopedVerdict, type MolBioVerificationRecord, type MolBioVerificationStatus, type SangerDifferenceDecision, type SangerReviewedSpan } from "./plasmid/identity";
import {
  createMolBioId,
  computeDirectVerificationEvidenceHash, reviewedFeatureKey, type SangerReviewedFeature,
  sangerVerdictLabel,
  sangerVerificationScopeSummary,
  normalizeProteinConsequenceStatus,
} from "./plasmid/identity";
import { SafeProcessConflictError, safeProcessFrontMatter, type SafeProcessOptions } from "./util/frontmatter-safe";
import { SANGER_SOURCE_FIELDS as SOURCE_FIELDS, type SangerSourceRevision } from "./plasmid/sanger-source-revision";
import { computeVaultRevision, isVaultRevision } from "./vault-revision";
import { computeSavedSangerReviewEvidenceHash, SANGER_MSA_REVIEW_EVIDENCE_VERSION } from "./plasmid/sanger-msa";
import { atomicProcessVaultText, AtomicVaultTextConflictError, mutateSourceFrontmatter, parseSourceFrontmatter } from "./util/source-frontmatter";
import { isResearchFrontmatterPrivate } from "../addons/gbrain/src/notebook-privacy.mjs";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { isMolBioNotebookFrontmatter } from "./notebook-note-markers";
import {
  CANONICAL_BUILT_AGAINST_KEY,
  CANONICAL_VERIFICATIONS_KEY,
  VERIFICATIONS_KEYS,
  BUILT_AGAINST_KEYS,
  CANONICAL_MSA_VERIFICATION_SNAPSHOT_KEY,
  MSA_VERIFICATION_SNAPSHOT_KEYS,
} from "./molbio-relation-keys";

const maskFencedCode: (source: string) => string = sharedMaskFencedCode;

export interface MolBioFrontmatterSnapshot {
  molbioId?: string;
  isPrivate: boolean;
  verification: MolBioVerificationRecord | null;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function readReviewedFeature(raw: unknown): SangerReviewedFeature | undefined {
  if (typeof raw !== "string") return;
  try {
    const feature = JSON.parse(raw);
    if (asString(feature?.name) && Number.isSafeInteger(feature.start) && Number.isSafeInteger(feature.end)
      && (feature.id === undefined || asString(feature.id))
      && (feature.strand === undefined || [-1, 0, 1].includes(feature.strand))) return feature;
  } catch { return; }
}

function asProteinConsequence(v: unknown): MolBioVerificationRecord["proteinConsequence"] {
  return normalizeProteinConsequenceStatus(v);
}

function readReviewedScope(value: unknown): MolBioVerificationRecord["reviewedScope"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const scope = value as Record<string, unknown>;
  const coordinates = ["referenceStart", "referenceEnd", "referenceLength", "readStart", "readEnd",
    "readLength", "readOffset", "searchedReadLength", "searchedReferenceLength", "informativeAlignedBases"];
  if (coordinates.some((key) => !Number.isSafeInteger(scope[key]) || (scope[key] as number) < 0)) return undefined;
  if (["readCoverage", "referenceCoverage"].some((key) => {
    const number = asNumber(scope[key]);
    return number == null || number < 0 || number > 1;
  })) return undefined;
  if (scope.confidence !== "accepted" && scope.confidence !== "weak" && scope.confidence !== "unaligned") return undefined;
  if (typeof scope.searchTruncated !== "boolean") return undefined;
  if (scope.evidenceSummary != null && typeof scope.evidenceSummary !== "string") return undefined;
  if (scope.referenceTopology != null && scope.referenceTopology !== "circular") return undefined;
  return { ...scope } as unknown as NonNullable<MolBioVerificationRecord["reviewedScope"]>;
}

function readReviewedSources(value: unknown): SangerSourceRevision[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources: SangerSourceRevision[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const source = item as Record<string, unknown>;
    if (!asString(source.path) || (source.kind !== "text" && source.kind !== "binary")
      || !isVaultRevision(source.revision) || asNumber(source.mtime) == null
      || (source.signalFingerprint !== undefined && (source.kind !== "binary" || !isVaultRevision(source.signalFingerprint)))
      || (source.untrusted !== undefined && (source.kind !== "binary" || typeof source.untrusted !== "boolean"))
      || !Number.isSafeInteger(source.size) || (source.size as number) < 0) return undefined;
    const participation = source.participation;
    if (participation != null && participation !== "evidence" && participation !== "weak" && participation !== "unaligned"
      && participation !== "outside-span" && participation !== "ambiguous" && participation !== "hidden" && participation !== "non-evidence" && participation !== "duplicate") return undefined;
    sources.push({
      ...(participation ? { participation } : {}),
      ...(isVaultRevision(source.signalFingerprint) ? { signalFingerprint: source.signalFingerprint } : {}),
      ...(source.untrusted === true ? { untrusted: true } : {}),
      ...(asString(source.placementLabel) ? { placementLabel: asString(source.placementLabel) } : {}),
      ...(asNumber(source.alignedIdentity) != null ? { alignedIdentity: asNumber(source.alignedIdentity) } : {}),
      ...(asNumber(source.coverage) != null ? { coverage: asNumber(source.coverage) } : {}),
      path: source.path as string, kind: source.kind, revision: source.revision,
      mtime: source.mtime as number, size: source.size as number,
    });
  }
  return sources;
}

const SCOPE_FIELDS = ["referenceStart", "referenceEnd", "referenceLength", "readStart", "readEnd",
  "readLength", "readOffset", "searchedReadLength", "searchedReferenceLength", "informativeAlignedBases",
  "readCoverage", "referenceCoverage", "confidence", "searchTruncated", "evidenceSummary",
  "placementStatus", "placementAmbiguous", "rawReadLength"] as const;
const PLASMID_SCOPE_PREFIX = "molbio-verification-scope-";
const PLASMID_SOURCE_PREFIX = "molbio-verification-source-";
const MSA_REVIEW_PREFIX = "molbio-msa-review-";

function kebab(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function writeFlatScope(fm: Record<string, unknown>, scope: NonNullable<MolBioVerificationRecord["reviewedScope"]>): void {
  fm["molbio-verification-reviewed-scope"] = scope.confidence === "unaligned"
    ? "unaligned" : scope.referenceCoverage === 1 ? "full" : "partial";
  for (const field of SCOPE_FIELDS) if (scope[field] != null) fm[`${PLASMID_SCOPE_PREFIX}${kebab(field)}`] = scope[field];
  if (scope.referenceTopology) fm[`${PLASMID_SCOPE_PREFIX}reference-topology`] = scope.referenceTopology;
}

function readFlatScope(fm: Record<string, unknown>): MolBioVerificationRecord["reviewedScope"] {
  const scope: Record<string, unknown> = {};
  for (const field of SCOPE_FIELDS) {
    const value = fm[`${PLASMID_SCOPE_PREFIX}${kebab(field)}`];
    if (value != null) scope[field] = value;
  }
  if (fm[`${PLASMID_SCOPE_PREFIX}reference-topology`] != null) {
    scope.referenceTopology = fm[`${PLASMID_SCOPE_PREFIX}reference-topology`];
  }
  return readReviewedScope(scope);
}

function writeFlatSources(fm: Record<string, unknown>, prefix: string, sources: readonly SangerSourceRevision[]): void {
  fm[`${prefix}reviewed-sources`] = sources.length;
  sources.forEach((source, index) => {
    for (const field of SOURCE_FIELDS) if (source[field] != null) fm[`${prefix}source-${index + 1}-${field}`] = source[field];
  });
}

function readFlatSources(fm: Record<string, unknown>, prefix: string): SangerSourceRevision[] | undefined {
  const count = fm[`${prefix}reviewed-sources`];
  if (!Number.isSafeInteger(count) || (count as number) < 0) return undefined;
  const availablePaths = Object.keys(fm).filter((key) =>
    key.startsWith(`${prefix}source-`) && key.endsWith("-path")).length;
  if ((count as number) > availablePaths) return undefined;
  const sources = Array.from({ length: count as number }, (_, index) =>
    Object.fromEntries(SOURCE_FIELDS.map((field) => [field, fm[`${prefix}source-${index + 1}-${field}`]])));
  return readReviewedSources(sources);
}

function clearFlatFields(fm: Record<string, unknown>, prefixes: readonly string[]): void {
  for (const key of Object.keys(fm)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) delete fm[key];
  }
}

function reviewBody(scope: MolBioVerificationRecord["reviewedScope"], sources: readonly SangerSourceRevision[] | undefined): string {
  const lines = ["### Reviewed Sanger evidence"];
  if (scope) {
    lines.push(`- Scope: ${sangerVerificationScopeSummary(scope)}.`);
    lines.push(`- Aligned read: ${scope.readStart}–${scope.readEnd} of ${scope.readLength} bp.`);
  }
  if (sources) {
    lines.push(`- Reviewed sources: ${sources.length}.`);
    for (const source of sources) lines.push(`  - ${JSON.stringify(source.path)} (${source.kind}; revision ${source.revision}).`);
  }
  return lines.join("\n");
}

function appendReviewBody(source: string, name: string, body: string): string {
  const start = `<!-- molbio:${name}:start -->`;
  const end = `<!-- molbio:${name}:end -->`;
  const section = `${start}\n${body}\n${end}`;
  const markers = maskFencedCode(source);
  const startAt = markers.lastIndexOf(start);
  const endAt = startAt < 0 ? -1 : markers.indexOf(end, startAt);
  if (endAt >= 0) {
    return source.slice(0, startAt) + (body ? section : "") + source.slice(endAt + end.length);
  }
  if (!body) return source;
  return `${source}${source.endsWith("\n") ? "\n" : "\n\n"}${section}\n`;
}

const FIRST_SIGNED_DIRECT_VERIFICATION_EVIDENCE_VERSION = 7;

/** Follow an observed vault rename, retaining the exact revision and fingerprint that were reviewed. */
export function renameDirectReviewSource(
  source: string, kind: "binary" | "text", oldPath: string, newPath: string,
  mutate: (source: string, mutator: (fm: Record<string, unknown>) => void) => string = mutateSourceFrontmatter,
): string {
  if (oldPath === newPath || !source.includes("molbio-verification-")) return source;
  const parsedFrontmatter = parseSourceFrontmatter(source).frontmatter;
  if (!parsedFrontmatter) return source;
  const rawFrontmatter = readCloningNoteMetadata(source, parsedFrontmatter);
  // Refuse if hidden cloning metadata overrides verification fields: frontmatter-only
  // mutation would leave the effective record out of sync with its recomputed hash.
  for (const key of Object.keys(rawFrontmatter)) {
    if (key.startsWith("molbio-verification-") && !Object.is(rawFrontmatter[key], parsedFrontmatter[key])) {
      return source;
    }
  }
  const { verification: review } = readMolBioFrontmatterRecord(rawFrontmatter);
  if (!review?.reviewedSources?.some(item => item.kind === kind && item.path === oldPath)) return source;
  if (kind === "binary" && review.traceFile !== oldPath) return source;
  // Policy bumps coerce verified records to warning for display, while the stored hash binds the persisted status.
  const canonicalReview = review.needsReview ? { ...review, status: "verified" as const } : review;
  const valid = review.evidenceHash === computeDirectVerificationEvidenceHash(canonicalReview);
  const hasHashKey = Object.prototype.hasOwnProperty.call(rawFrontmatter, "molbio-verification-evidence-hash");
  const hasVersionKey = Object.prototype.hasOwnProperty.call(rawFrontmatter, "molbio-verification-evidence-version");
  const rawVersion = rawFrontmatter["molbio-verification-evidence-version"];
  const unsignedLegacy = !hasHashKey && (
    !hasVersionKey
    || (typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion >= 1
      && rawVersion < FIRST_SIGNED_DIRECT_VERIFICATION_EVIDENCE_VERSION)
  );
  // Unsigned legacy reviews may follow a move, but must remain unsigned.
  if (!valid && !unsignedLegacy) return source;
  const basename = (path: string) => path.split("/").pop()!.replace(/\.md$/i, "");
  const referenceName = kind !== "text" ? review.referenceName
    : review.referenceName === oldPath ? newPath
    : review.referenceName === basename(oldPath) ? basename(newPath) : review.referenceName;
  const next = mutate(source, fm => {
    if (referenceName) fm["molbio-verification-reference"] = referenceName;
    if (kind === "binary") fm["molbio-verification-trace"] = newPath;
    const old = fm["molbio-verification-reviewed-sources"];
    if (Array.isArray(old)) {
      fm["molbio-verification-reviewed-sources"] = old.map((item: unknown) =>
        item && typeof item === "object" && "kind" in item && item.kind === kind && "path" in item && item.path === oldPath
          ? { ...item, path: newPath } : item);
    } else {
      for (const [index, item] of review.reviewedSources!.entries()) {
        if (item.kind === kind && item.path === oldPath) fm[`${PLASMID_SOURCE_PREFIX}${index + 1}-path`] = newPath;
      }
    }
    if (valid) fm["molbio-verification-evidence-hash"] = computeDirectVerificationEvidenceHash({
      ...canonicalReview, referenceName, traceFile: kind === "binary" ? newPath : canonicalReview.traceFile, reviewedSources: canonicalReview.reviewedSources!.map(item =>
        item.kind === kind && item.path === oldPath ? { ...item, path: newPath } : item),
    });
  });
  const start = "<!-- molbio:plasmid-review:start -->", end = "<!-- molbio:plasmid-review:end -->";
  const masked = maskFencedCode(next);
  const from = masked.lastIndexOf(start), to = from < 0 ? -1 : masked.indexOf(end, from + start.length);
  if (to < 0) return next;
  const before = `  - ${JSON.stringify(oldPath)} (${kind}; revision `;
  const after = `  - ${JSON.stringify(newPath)} (${kind}; revision `;
  return next.slice(0, from) + next.slice(from, to).split("\n").map(line =>
    line.startsWith(before) ? after + line.slice(before.length) : line).join("\n") + next.slice(to);
}

async function writeFrontmatterAndReview(
  app: App, file: TFile, mutator: (fm: Record<string, unknown>, source?: string) => void,
  name: string, body: string | null | (() => string), opts?: Pick<SafeProcessOptions, "expectedMtime" | "expectedRevision" | "assertCurrent">,
): Promise<void> {
  if (body == null) {
    await safeProcessFrontMatter(app, file, mutator, opts);
    return;
  }
  if (typeof app.vault?.process !== "function") {
    await safeProcessFrontMatter(app, file, mutator, opts);
    return;
  }
  const beforeMtime = file.stat.mtime;
  if (opts?.expectedMtime != null && beforeMtime !== opts.expectedMtime) {
    throw new SafeProcessConflictError(file, opts.expectedMtime, beforeMtime);
  }
  const vault = app.vault as typeof app.vault & { cachedRead?: (target: TFile) => Promise<string> };
  let expectedRevision = opts?.expectedRevision;
  if (opts?.expectedMtime != null && expectedRevision == null) {
    const source = typeof vault.read === "function" ? await vault.read(file)
      : typeof vault.cachedRead === "function" ? await vault.cachedRead(file) : null;
    if (source == null) throw new Error(`Authoritative source unavailable for ${file.path}; refusing review write.`);
    expectedRevision = computeVaultRevision(source);
  }
  await atomicProcessVaultText(app, file, (source) => {
    if ((opts?.expectedMtime != null && file.stat.mtime !== opts.expectedMtime)
      || (expectedRevision != null && computeVaultRevision(source) !== expectedRevision)) {
      throw new SafeProcessConflictError(file, opts?.expectedMtime ?? beforeMtime, file.stat.mtime);
    }
    opts?.assertCurrent?.();
    const next = mutateSourceFrontmatter(source, fm => mutator(fm, source));
    return appendReviewBody(next, name, typeof body === "function" ? body() : body);
  });
}

const VERIFICATION_DETAIL_KEYS = [
  "molbio-verification-at",
  "molbio-verification-evidence-hash",
  "molbio-verification-reviewed-span",
  "molbio-verification-reviewed-span-label",
  "molbio-verification-reviewed-feature",
  "molbio-verification-accepted-differences",
  "molbio-verification-read-errors",
  "molbio-verification-unresolved-differences",
  "molbio-verification-outside-span-differences",
  "molbio-verification-decisions",
  "molbio-verification-evidence-version",
  "molbio-verification-trace",
  "molbio-verification-sample",
  "molbio-verification-reference",
  "molbio-verification-reference-id",
  "molbio-verification-reference-fingerprint",
  "molbio-verification-identity",
  "molbio-verification-length",
  "molbio-verification-reviewed-scope",
  "molbio-verification-reviewed-sources",
  "molbio-verification-mismatches",
  "molbio-verification-ambiguous-calls",
  "molbio-verification-insertions",
  "molbio-verification-deletions",
  "molbio-verification-net-length-change",
  "molbio-verification-protein-consequence",
  // Legacy, scientifically unvalidated consequence fields. Read-only below.
  "molbio-verification-silent",
  "molbio-verification-nonsilent",
  "molbio-verification-frameshift",
  "molbio-verification-summary",
] as const;

export function readMolBioFrontmatter(app: App, file: TFile): MolBioFrontmatterSnapshot {
  const fm = app.metadataCache.getFileCache(file)?.frontmatter;
  return readMolBioFrontmatterRecord(fm);
}

/** Parse managed metadata from the exact Markdown source already in hand. */
export function readMolBioFrontmatterFromSource(source: string): MolBioFrontmatterSnapshot {
  const frontmatter = parseSourceFrontmatter(source).frontmatter;
  return readMolBioFrontmatterRecord(readCloningNoteMetadata(source, frontmatter));
}

/** Parse managed identity/verification fields from an authoritative record. */
export function readMolBioFrontmatterRecord(
  fm: Record<string, unknown> | null | undefined,
): MolBioFrontmatterSnapshot {
  const molbioId = asString(fm?.["molbio_id"]) ?? asString(fm?.["molbio-id"]);
  const value = fm?.["molbio-verification-status"];
  const statusRaw = typeof value === "string" ? value.trim().toLowerCase() : value;
  const status: MolBioVerificationStatus =
    statusRaw === "verified" || statusRaw === "warning" || statusRaw === "unverified"
      ? statusRaw
      : "unverified";
  const evidenceVersion = asNumber(fm?.["molbio-verification-evidence-version"]);
  const needsReview = directVerificationNeedsReview(fm);
  const summary = asString(fm?.["molbio-verification-summary"]);
  const proteinConsequence = asProteinConsequence(
    fm?.["molbio-verification-protein-consequence"],
  );
  const span = /^(\d+)\.\.(\d+)$/.exec(asString(fm?.["molbio-verification-reviewed-span"]) ?? "");
  const outside = fm?.["molbio-verification-outside-span-differences"];
  const verification =
    status === "unverified"
      && summary == null
      && asString(fm?.["molbio-verification-at"]) == null
      && asString(fm?.["molbio-verification-trace"]) == null
      && asString(fm?.["molbio-verification-reference"]) == null
      && proteinConsequence == null
      ? null
      : {
          status: needsReview ? "warning" as const : status,
          evidenceVersion,
          evidenceHash: asString(fm?.["molbio-verification-evidence-hash"]),
          reviewedSpan: span ? { start: Number(span[1]), end: Number(span[2]) } : undefined,
          reviewedFeature: readReviewedFeature(fm?.["molbio-verification-reviewed-feature"]),
          reviewedSpanLabel: asString(fm?.["molbio-verification-reviewed-span-label"]),
          acceptedDifferences: asNumber(fm?.["molbio-verification-accepted-differences"]),
          readErrors: asNumber(fm?.["molbio-verification-read-errors"]),
          unresolvedDifferences: asNumber(fm?.["molbio-verification-unresolved-differences"]),
          outsideReviewedSpan: Array.isArray(outside) ? outside.filter((v): v is string => typeof v === "string") : undefined,
          differenceDecisions: fm ? readFlatDecisions(fm, "molbio-verification-") : undefined,
          needsReview,
          verifiedAt: asString(fm?.["molbio-verification-at"]),
          traceFile: asString(fm?.["molbio-verification-trace"]),
          traceSample: asString(fm?.["molbio-verification-sample"]),
          referenceName: asString(fm?.["molbio-verification-reference"]),
          referenceId: asString(fm?.["molbio-verification-reference-id"]),
          referenceFingerprint: asString(fm?.["molbio-verification-reference-fingerprint"]),
          alignmentIdentity: asNumber(fm?.["molbio-verification-identity"]),
          alignedLength: asNumber(fm?.["molbio-verification-length"]),
          reviewedScope: readReviewedScope(fm?.["molbio-verification-reviewed-scope"])
            ?? (fm ? readFlatScope(fm) : undefined),
          reviewedSources: readReviewedSources(fm?.["molbio-verification-reviewed-sources"])
            ?? (fm ? readFlatSources(fm, "molbio-verification-") : undefined),
          mismatches: asNumber(fm?.["molbio-verification-mismatches"]),
          ambiguousCalls: asNumber(fm?.["molbio-verification-ambiguous-calls"]) ?? 0,
          insertions: asNumber(fm?.["molbio-verification-insertions"]),
          deletions: asNumber(fm?.["molbio-verification-deletions"]),
          netLengthChange: asNumber(fm?.["molbio-verification-net-length-change"]),
          proteinConsequence,
          silentMutations: asNumber(fm?.["molbio-verification-silent"]),
          nonsilentMutations: asNumber(fm?.["molbio-verification-nonsilent"]),
          frameshift: typeof fm?.["molbio-verification-frameshift"] === "boolean"
            ? fm?.["molbio-verification-frameshift"]
            : undefined,
          summary,
        };
  return { molbioId, isPrivate: isResearchFrontmatterPrivate(fm), verification };
}

/**
 * Change only the canonical private flag and preserve every other property.
 * `expectedPrivate` and `expectedPath` let the file menu refuse a note whose privacy or path changed since it opened.
 * `opts` can tie the write to exact source the caller captured (`expectedRevision`) and re-check the caller's state
 * inside the source transaction (`assertCurrent`). `source` is the exact text committed, when the writer reports it.
 */
export async function setMolBioNotePrivacy(
  app: App,
  file: TFile,
  isPrivate: boolean,
  expectedPrivate?: boolean,
  expectedPath = file.path,
  opts?: Pick<SafeProcessOptions, "expectedRevision" | "assertCurrent" | "beforeCommit">,
): Promise<{ frontmatter: Record<string, unknown>; isPrivate: boolean; source?: string }> {
  let frontmatter: Record<string, unknown> = {};
  // The file menu passes the privacy it showed and the path it opened on; Team memory's Don't share passes `opts`.
  const fileMenuCurrent = expectedPrivate === undefined ? undefined : () => {
    if (file.path !== expectedPath || app.vault.getAbstractFileByPath(expectedPath) !== file) throw new Error("Note moved or changed. Reopen the file menu and try again.");
  };
  // The final replacement checks again: staging is async, so the note can move and another take its path after the first check.
  const options = fileMenuCurrent || opts
    ? {
      ...opts,
      assertCurrent: () => { fileMenuCurrent?.(); opts?.assertCurrent?.(); },
      beforeCommit: () => { fileMenuCurrent?.(); opts?.beforeCommit?.(); },
    }
    : undefined;
  const source = await safeProcessFrontMatter(app, file, (fm) => {
    if (expectedPrivate !== undefined && !isMolBioNotebookFrontmatter(fm)) {
      throw new Error("Note is no longer a Notebook entry. Reopen the file menu.");
    }
    if (expectedPrivate !== undefined && isResearchFrontmatterPrivate(fm) !== expectedPrivate) {
      throw new Error("Note privacy changed. Reopen the file menu and try again.");
    }
    fm.private = isPrivate;
    frontmatter = { ...fm };
  }, options);
  return {
    frontmatter,
    isPrivate: isResearchFrontmatterPrivate(frontmatter),
    ...(source === undefined ? {} : { source }),
  };
}

/**
 * Callers that want to detect mid-air collisions can snapshot
 * `file.stat.mtime` before they decide to mutate (typically at modal-open
 * or button-click time) and pass it via `opts.expectedMtime`. The write
 * throws `SafeProcessConflictError` if a foreign tool has rewritten the
 * file in the meantime. Callers who don't pass the snapshot get the
 * legacy unguarded behaviour.
 */
export async function ensureMolBioId(
  app: App,
  file: TFile,
  opts?: { expectedMtime?: number },
): Promise<string> {
  const existing = readMolBioFrontmatterFromSource(await app.vault.read(file)).molbioId;
  if (existing) return existing;
  let nextId = "";
  await safeProcessFrontMatter(
    app,
    file,
    (fm) => {
      const current = asString(fm["molbio_id"]) ?? asString(fm["molbio-id"]);
      nextId = current ?? createMolBioId("mbp");
      if (!current) fm["molbio_id"] = nextId;
    },
    opts,
  );
  return nextId;
}

export async function writeVerificationRecord(
  app: App,
  file: TFile,
  record: MolBioVerificationRecord | null,
  opts?: Pick<SafeProcessOptions, "expectedMtime" | "expectedRevision" | "assertCurrent">,
): Promise<void> {
  await writeFrontmatterAndReview(app, file, (fm) => {
    if (!asString(fm["molbio_id"]) && !asString(fm["molbio-id"])) {
      fm["molbio_id"] = createMolBioId("mbp");
    }
    // A verification record is a snapshot, not a sparse patch. Clear every
    // optional key first so a newer trace cannot inherit stale sample,
    // reference, or legacy consequence values from an earlier verification.
    for (const key of VERIFICATION_DETAIL_KEYS) delete fm[key];
    clearFlatFields(fm, [PLASMID_SCOPE_PREFIX, PLASMID_SOURCE_PREFIX, "molbio-verification-decision-"]);
    if (record == null) {
      fm["molbio-verification-status"] = "unverified";
      return;
    }
    const safeStatus: MolBioVerificationStatus =
      record.status === "verified" || record.status === "warning" || record.status === "unverified"
        ? record.status
        : "unverified";
    fm["molbio-verification-status"] = safeStatus;
    if (record.evidenceVersion != null) fm["molbio-verification-evidence-version"] = record.evidenceVersion;
    if (record.verifiedAt != null) fm["molbio-verification-at"] = record.verifiedAt;
    if (record.traceFile != null) fm["molbio-verification-trace"] = record.traceFile;
    if (record.traceSample != null) fm["molbio-verification-sample"] = record.traceSample;
    if (record.referenceName != null) fm["molbio-verification-reference"] = record.referenceName;
    const selfReview = record.referenceFingerprint && record.reviewedSources?.some(item => item.kind === "text" && item.path === file.path);
    const referenceId = selfReview ? asString(fm["molbio_id"]) ?? asString(fm["molbio-id"]) : record.referenceId;
    if (referenceId != null) fm["molbio-verification-reference-id"] = referenceId;
    if (record.referenceFingerprint != null) fm["molbio-verification-reference-fingerprint"] = record.referenceFingerprint;
    if (record.alignmentIdentity != null) {
      fm["molbio-verification-identity"] = Math.round(record.alignmentIdentity * 1000) / 10;
    }
    if (record.alignedLength != null) fm["molbio-verification-length"] = record.alignedLength;
    if (record.reviewedScope != null) writeFlatScope(fm, record.reviewedScope);
    if (record.reviewedSources != null) {
      writeFlatSources(fm, "molbio-verification-", record.reviewedSources);
    }
    if (record.mismatches != null) fm["molbio-verification-mismatches"] = record.mismatches;
    if (record.ambiguousCalls != null) fm["molbio-verification-ambiguous-calls"] = record.ambiguousCalls;
    if (record.insertions != null) fm["molbio-verification-insertions"] = record.insertions;
    if (record.deletions != null) fm["molbio-verification-deletions"] = record.deletions;
    if (record.netLengthChange != null) {
      fm["molbio-verification-net-length-change"] = record.netLengthChange;
    }
    const safeProteinConsequence = asProteinConsequence(record.proteinConsequence);
    if (safeProteinConsequence != null) {
      // Persist only the bounded status. Detailed CDS/codon reports belong in
      // an operation-report JSON cell, never in plasmid frontmatter.
      fm["molbio-verification-protein-consequence"] = safeProteinConsequence;
    }
    if (record.reviewedSpan) fm["molbio-verification-reviewed-span"] = `${record.reviewedSpan.start}..${record.reviewedSpan.end}`;
    if (record.reviewedFeature) fm["molbio-verification-reviewed-feature"] = reviewedFeatureKey(record.reviewedFeature);
    if (record.reviewedSpanLabel) fm["molbio-verification-reviewed-span-label"] = record.reviewedSpanLabel;
    if (record.acceptedDifferences != null) fm["molbio-verification-accepted-differences"] = record.acceptedDifferences;
    if (record.readErrors != null) fm["molbio-verification-read-errors"] = record.readErrors;
    if (record.unresolvedDifferences != null) fm["molbio-verification-unresolved-differences"] = record.unresolvedDifferences;
    if (record.outsideReviewedSpan) fm["molbio-verification-outside-span-differences"] = [...record.outsideReviewedSpan];
    writeFlatDecisions(fm, "molbio-verification-", record.differenceDecisions);
    if (record.evidenceVersion != null) fm["molbio-verification-evidence-hash"] = computeDirectVerificationEvidenceHash({
      ...record, referenceId, alignmentIdentity: asNumber(fm["molbio-verification-identity"]),
      proteinConsequence: safeProteinConsequence,
    });
    if (record.summary != null) fm["molbio-verification-summary"] = record.summary;
  }, "plasmid-review", record?.reviewedScope || record?.reviewedSources
    ? reviewBody(record.reviewedScope, record.reviewedSources) : "", opts);
}

// ────────────────────────────────────────────────────────────────────────────
// Bidirectional MSA ↔ plasmid verification linking.
//
// The single-trace verification flow above writes the full 13-key verification
// record onto the plasmid. The MSA flow is different: an MSA can be the
// *verifier* of a plasmid, but it lives in its own .md note alongside many
// other reads, so the linkage is recorded as two thin frontmatter pointers:
//
//   • on the MSA note:    `built_against: <plasmid-note-path>`  (forward link)
//   • on the plasmid note: `verifications: [<msa-note-path>, …]`  (reverse link)
//
// The reverse link uses set semantics — appending the same MSA path twice
// produces one entry, never two. This is the key invariant the helper must
// preserve so repeated "Mark verified" clicks don't accumulate duplicates.
//
// A MolBioVerificationRecord describes a single trace. MSA verification
// associates multiple reads with one plasmid, so its links live separately.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of a plasmid note's reverse-verification list. Returned
 * by `readVerificationsList` so UIs can render the "Verified by N MSAs" badge
 * (and the per-MSA links beneath it) without re-parsing frontmatter shapes.
 */
export interface VerificationsListSnapshot {
  /** Deduplicated, in-order list of MSA-note paths from `verifications:`. */
  msaPaths: string[];
}

function asIsoString(v: unknown): string | undefined {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  return asString(v);
}

function splitWikiLinkScalar(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWiki = false;
  for (let i = 0; i < value.length; i++) {
    if (!inWiki && value[i] === "[" && value[i + 1] === "[" && value.indexOf("]]", i + 2) >= 0) {
      inWiki = true;
      current += "[[";
      i++;
      continue;
    }
    if (inWiki && value[i] === "]" && value[i + 1] === "]") {
      inWiki = false;
      current += "]]";
      i++;
      continue;
    }
    if (!inWiki && (value[i] === "," || value[i] === ";" || value[i] === "\n")) {
      const part = current.trim();
      if (part) out.push(part);
      current = "";
      continue;
    }
    current += value[i];
  }
  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

function verificationListEntries(app: App, fromPath: string, value: unknown): string[] {
  const expandScalar = (raw: string, fromArray: boolean): string[] => {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.includes("[[")) {
      if (/^\[\[[^[\]]+\]\]$/.test(trimmed)) return [trimmed];
      return splitWikiLinkScalar(trimmed);
    }
    if (fromArray) return [trimmed];
    const resolves = (candidate: string): boolean => Boolean(
      app.vault?.getAbstractFileByPath?.(candidate)
      ?? app.metadataCache?.getFirstLinkpathDest?.(candidate, fromPath),
    );
    if (resolves(trimmed)) return [trimmed];
    if (/[,;\n]/.test(trimmed)) {
      const parts = splitWikiLinkScalar(trimmed);
      if (parts.length > 1 && parts.every((part) => /\.md$/i.test(part) || resolves(part))) {
        return parts;
      }
    }
    return [trimmed];
  };
  if (value == null) return [];
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .flatMap((v) => expandScalar(v, true));
  }
  if (typeof value === "string") {
    return expandScalar(value, false);
  }
  return [];
}

/**
 * Read the reverse-verification list from a plasmid note's frontmatter.
 * Tolerates both string-singleton ("verifications: foo.md") and list shapes,
 * and accepts both the canonical key (`verifications`) and the namespaced
 * alias (`molbio-verifications`). Deduplicates across both keys.
 */
export function readVerificationsList(
  app: App,
  file: TFile,
  frontmatter?: Record<string, unknown>,
): VerificationsListSnapshot {
  return { msaPaths: linkedMsaEntries(app, file, frontmatter).map((entry) => entry.target) };
}

/**
 * Each distinct review a reference's `verifications:` names. A plain path and
 * a wikilink (alias, heading, no extension) to the same note are one entry:
 * `path` is the entry as a link path, `target` the vault path it resolves to.
 */
function linkedMsaEntries(
  app: App, reference: TFile, frontmatter?: Record<string, unknown>,
): Array<{ path: string; target: string }> {
  const fm = frontmatter ?? app.metadataCache.getFileCache(reference)?.frontmatter;
  const entries: Array<{ path: string; target: string }> = [];
  if (!fm) return entries;
  const seen = new Set<string>();
  for (const key of VERIFICATIONS_KEYS) {
    for (const raw of verificationListEntries(app, reference.path, fm[key])) {
      const target = verificationTarget(app, raw, reference.path);
      const path = raw.startsWith("[[") ? raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].split("#")[0].trim() : raw;
      if (path && !seen.has(target)) {
        seen.add(target);
        entries.push({ path, target });
      }
    }
  }
  return entries;
}

/** The vault path a `verifications:` entry names, read as `built_against` is. */
function verificationTarget(app: App, entry: string, fromPath: string): string {
  return builtAgainstPaths(app, entry, fromPath).at(-1)!;
}

/**
 * Read the forward-verification link from an MSA note's frontmatter.
 * Returns the plasmid note path the MSA is anchored against, or null if no
 * `built_against` key (or alias) is present. Accepts both canonical and
 * namespaced spellings.
 */
export function readBuiltAgainst(app: App, file: TFile): string | null {
  return readBuiltAgainstPaths(app, file)[0] ?? null;
}

export function readBuiltAgainstPaths(app: App, file: TFile): string[] {
  const fields = app.metadataCache.getFileCache(file)?.frontmatter;
  if (!fields) return [];
  return [...new Set(msaReviewRecords(fields).flatMap(record => msaRecordReference(app, file.path, record) ?? []))];
}

export function msaRecordReference(app: App, path: string, fm: Record<string, unknown>): string | null {
  for (const key of BUILT_AGAINST_KEYS) {
    const value = fm[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return builtAgainstPaths(app, value, path).at(-1)!;
    }
  }
  return null;
}

/**
 * The paths a `built_against` value names. "Update note references to links"
 * rewrites it as a wikilink, perhaps with an alias; a plain path names itself.
 */
function builtAgainstPaths(app: App, value: string, fromPath: string): string[] {
  const raw = value.trim();
  if (!raw.startsWith("[[")) return [raw];
  const link = raw.slice(2).replace(/\]\]$/, "").split("|")[0].split("#")[0].trim();
  const exact = /\.md$/i.test(link) ? link : `${link}.md`;
  const resolved = app.metadataCache.getFirstLinkpathDest?.(link, fromPath)?.path;
  return app.vault.getAbstractFileByPath?.(exact) || !resolved ? [exact] : [exact, resolved];
}

function isReviewFile(file: TAbstractFile | null | undefined): file is TFile {
  return !!file && "extension" in file && typeof file.extension === "string";
}

/** Resolved scientific hashes plus whole-file checks against frozen source revisions. */
export interface SangerReviewEvidenceHashes extends ReadonlyMap<string, ReadonlySet<string>> {
  /** Existing saved v6 bindings whose external sources still match. */
  readonly sourceEvidenceHashes?: ReadonlySet<string>;
  /** Review note paths whose evidence check encountered a transient read error or stat shift. */
  readonly unsettledPaths?: ReadonlySet<string>;
}

/**
 * A relationship alone (including old snapshots without a verdict) is not verification.
 * With `referenceFingerprints` (the reference note's current sequences, from
 * sangerReferenceFingerprints), a review verifies only while the reference
 * still holds the block and bases it reviewed, the reference half of the
 * Sanger view's evidence hash. `evidenceHashes` also checks the reads,
 * visibility, trim, placement and frozen source revisions. Without resolved
 * reference and source evidence a saved pass is only "unchecked".
 */
export function isVerifiedMsaReview(
  app: App, msaPath: string, referencePath: string,
  frontmatterByPath?: ReadonlyMap<string, Record<string, unknown> | null>,
  referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes,
): boolean {
  return msaReviewState(app, msaPath, referencePath, frontmatterByPath, referenceFingerprints, evidenceHashes) === "verified";
}

/** Project a block's flat Properties into the same schema used for a single review. */
export function msaReviewRecords(fm: Record<string, unknown>): Record<string, unknown>[] {
  const siblings = new Map<number, Record<string, unknown>>();
  for (const [key, value] of Object.entries(fm)) {
    const match = /^molbio-msa-review-block-([1-9]\d*)-(.+)$/.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    const record = siblings.get(index) ?? {};
    record[match[2] === "reference-path" ? CANONICAL_BUILT_AGAINST_KEY : MSA_REVIEW_PREFIX + match[2]] = value;
    siblings.set(index, record);
  }
  const out: Record<string, unknown>[] = [fm];
  const seenBlockIds = new Set<string>();
  const topId = asString(fm[MSA_REVIEW_PREFIX + "block-id"]);
  if (topId) seenBlockIds.add(topId);
  for (const index of [...siblings.keys()].sort((a, b) => a - b)) {
    const record = siblings.get(index)!;
    const id = asString(record[MSA_REVIEW_PREFIX + "block-id"]);
    if (id) {
      if (seenBlockIds.has(id)) continue;
      seenBlockIds.add(id);
    }
    out.push(record);
  }
  return out;
}

/** Every saved block contributes its own dependencies and, when current, its scope. */
export function readMsaReviewSnapshots(
  app: App, file: TFile,
  verifiedFor?: { path: string; fingerprints: () => ReadonlySet<string>; evidence?: SangerReviewEvidenceHashes },
): MsaVerificationSnapshot[] {
  const fields = app.metadataCache.getFileCache(file)?.frontmatter;
  if (!fields) return [];
  const flat = msaReviewRecords(fields).flatMap(record => {
    if (verifiedFor && reviewStateForRecord(app, file, record, verifiedFor.path,
      verifiedFor.fingerprints, verifiedFor.evidence) !== "verified") return [];
    return readFlatMsaSnapshot(record) ?? [];
  });
  if (flat.length > 0 || verifiedFor) return flat;
  const legacy = readMsaSnapshotFromRecord(fields);
  return legacy ? [legacy] : [];
}

export function msaReviewForBlock(fm: Record<string, unknown>, blockId?: string, multiple = false) {
  const records = msaReviewRecords(fm);
  return records.find(record => blockId && record[MSA_REVIEW_PREFIX + "block-id"] === blockId)
    ?? (!multiple && records.length === 1 && (!blockId || !fm[MSA_REVIEW_PREFIX + "block-id"]) ? fm : undefined);
}

/**
 * Canonical signature for one block's saved review record, normalized identically
 * whether the record sits at top level or in a sibling slot.
 */
export function serializeMsaBlockReviewRecord(
  fm: Record<string, unknown> | null | undefined,
  blockId: string,
  multiple = true,
  app?: App,
  msaPath?: string,
): string {
  if (!fm || !blockId) return "none";
  const record = msaReviewForBlock(fm, blockId, multiple);
  if (!record) return "none";
  const normalized: Record<string, unknown> = {};
  const ref = app && msaPath
    ? msaRecordReference(app, msaPath, record)
    : BUILT_AGAINST_KEYS.map(key => asString(record[key])).find(Boolean) ?? null;
  if (ref) normalized[CANONICAL_BUILT_AGAINST_KEY] = ref;
  const flat = readFlatMsaSnapshot(record);
  const sourceRecord = flat
    ? record
    : (() => {
        const legacy = readMsaSnapshotFromRecord(record);
        return legacy ? serializeFlatSnapshot(legacy) : record;
      })();
  for (const [key, value] of Object.entries(sourceRecord)) {
    if (key.startsWith(MSA_REVIEW_PREFIX) && !/^molbio-msa-review-block-\d+-/.test(key)) {
      normalized[key] = value instanceof Date && !Number.isNaN(value.getTime())
        ? value.toISOString()
        : value;
    }
  }
  if (record === fm) {
    if (!asIsoString(normalized[MSA_REVIEW_PREFIX + "reviewed-at"])) {
      const topReviewed = asIsoString(fm["molbio-msa-reviewed-at"]);
      if (topReviewed) normalized[MSA_REVIEW_PREFIX + "reviewed-at"] = topReviewed;
    }
    if (!asIsoString(normalized[MSA_REVIEW_PREFIX + "verified-at"])
      && readMsaSnapshotFromRecord(record)?.status === "verified") {
      const topVerified = asIsoString(fm["molbio-msa-verified-at"]);
      if (topVerified) normalized[MSA_REVIEW_PREFIX + "verified-at"] = topVerified;
    }
  }
  const entries = Object.entries(normalized);
  if (entries.length === 0) return "none";
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Shared saved-review freshness rule. null: no current verdict (no verdict, an older evidence
 * version, another reference, a deleted one, a reference that no longer holds
 * the reviewed bases, or a trace that is gone or has another size).
 * "unchecked": the verdict holds, but nothing here says whether it still
 * applies: the review was saved before reviews recorded their reference, or a
 * trace has another mtime or whole-file revision, or source evidence is unavailable.
 * This synchronous rule checks trace stats; callers can supply the resolved
 * full evidence hashes from loadSangerReviewEvidenceHashes as well.
 */
export function msaReviewState(
  app: App, msaPath: string, referencePath: string,
  frontmatterByPath?: ReadonlyMap<string, Record<string, unknown> | null>,
  referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes, blockId?: string,
): MolBioVerificationStatus | "unchecked" | null {
  const clean = msaPath.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].split("#")[0].trim();
  const file = app.metadataCache.getFirstLinkpathDest?.(clean, referencePath)
    ?? app.vault.getAbstractFileByPath?.(clean);
  if (!isReviewFile(file) || file.extension !== "md") return null;
  // A deleted reference verifies nothing.
  if (referenceFingerprints && !app.vault.getAbstractFileByPath(referencePath)) return null;
  const fm = frontmatterByPath?.has(file.path) ? frontmatterByPath.get(file.path)
    : app.metadataCache.getFileCache(file)?.frontmatter;
  if (!fm || isRepairStubFrontmatter(fm)) return null;
  const candidates = blockId ? [msaReviewForBlock(fm, blockId)] : msaReviewRecords(fm);
  const states = candidates.map(record => record && reviewStateForRecord(app, file, record, referencePath, referenceFingerprints, evidenceHashes));
  return states.find(state => state === "verified") ?? states.find(state => state != null) ?? null;
}

function reviewStateForRecord(
  app: App, file: TFile, fm: Record<string, unknown>, referencePath: string,
  referenceFingerprints?: () => ReadonlySet<string>, evidenceHashes?: SangerReviewEvidenceHashes,
): MolBioVerificationStatus | "unchecked" | null {
  const snapshot = readFlatMsaSnapshot(fm);
  // A scoped verdict may retain differences outside its span. Inside it,
  // every difference must be resolved; read errors are counted separately.
  if (!snapshot?.status || !BUILT_AGAINST_KEYS.some((key) => typeof fm[key] === "string"
    && builtAgainstPaths(app, fm[key], file.path).includes(referencePath))
    || snapshot.evidenceVersion !== SANGER_MSA_REVIEW_EVIDENCE_VERSION || !snapshot.evidenceHash) return null;
  if (snapshot.status === "verified" && !hasCurrentBoundMsaPass(snapshot)) return null;
  const reviewed = snapshot.reviewedReferenceFingerprint;
  // Compare resolved scientific evidence, never the review note's mtime:
  // saving its frontmatter and generated review also changes that timestamp.
  const scientificHash = /^(fnv1a64:[0-9a-f]{16}):[0-9a-f]{16}$/.exec(snapshot.evidenceHash)?.[1];
  if (!scientificHash || computeSavedSangerReviewEvidenceHash(scientificHash, snapshot) !== snapshot.evidenceHash
    || (evidenceHashes && !evidenceHashes.get(file.path)?.has(scientificHash))) return null;
  // The review note and the reference are rewritten by saving; the reads are not.
  let touched = false;
  for (const source of snapshot.reviewedSources ?? []) {
    if (source.kind === "text" && (source.path === file.path || source.path === referencePath)) continue;
    const trace = app.vault.getAbstractFileByPath(source.path);
    const stat = trace && "stat" in trace ? trace.stat : null;
    if (!stat || typeof stat !== "object" || !("size" in stat) || stat.size !== source.size) return null;
    touched ||= !("mtime" in stat) || stat.mtime !== source.mtime;
  }
  if (reviewed && referenceFingerprints && !referenceFingerprints().has(reviewed)) return null;
  // Only a saved pass can become "Verified earlier". Other verdicts never
  // claimed verification and keep their wording when source proof is missing.
  return snapshot.status === "verified" && (!reviewed || touched || !referenceFingerprints
    || !evidenceHashes || !evidenceHashes.sourceEvidenceHashes?.has(snapshot.evidenceHash)) ? "unchecked" : snapshot.status;
}

/** Shown where a review saved before verdicts existed would otherwise vanish. */
export const MSA_REVIEW_NO_VERDICT_LABEL = "Reviewed, no verdict recorded";
export const MSA_BUILT_NOT_REVIEWED_LABEL = "Built, not reviewed";

/** A removed status on a versioned verdict is damaged evidence, not a legacy review. */
function hasRecordedMsaVerdict(fm: Record<string, unknown>): boolean {
  // Before verdicts existed, snapshots could already record a scientific hash.
  // A current binding or any verdict field distinguishes a removed status from
  // that older evidence-only record.
  return fm[`${MSA_REVIEW_PREFIX}evidence-version`] === SANGER_MSA_REVIEW_EVIDENCE_VERSION
    || /^fnv1a64:[0-9a-f]{16}:[0-9a-f]{16}$/.test(String(fm[`${MSA_REVIEW_PREFIX}evidence-hash`] ?? ""))
    || ["status", "differences", "ambiguous-calls", "accepted-differences", "unresolved-differences",
      "outside-span-differences", "read-errors"].some(key => fm[`${MSA_REVIEW_PREFIX}${key}`] != null);
}

/**
 * `verifications:` entries whose review predates recorded verdicts. They are
 * listed apart from Verified, never counted as verified, and reopen the review.
 */
export function readUnverdictedMsaPaths(
  app: App, reference: TFile, frontmatter?: Record<string, unknown>,
  frontmatterByPath?: ReadonlyMap<string, Record<string, unknown> | null>,
): string[] {
  return linkedMsaEntries(app, reference, frontmatter).map((entry) => entry.path).filter((clean) => {
    const file = app.metadataCache.getFirstLinkpathDest?.(clean, reference.path)
      ?? app.vault.getAbstractFileByPath?.(clean);
    if (!isReviewFile(file) || file.extension !== "md") return false;
    const review = frontmatterByPath?.has(file.path) ? frontmatterByPath.get(file.path)
      : app.metadataCache.getFileCache(file)?.frontmatter;
    if (!review) return false;
    const forRef = msaReviewRecords(review).filter((record) => msaRecordReference(app, file.path, record) === reference.path);
    const relevant = forRef.length ? forRef : [review];
    return !relevant.some(hasRecordedMsaVerdict);
  });
}

/** Re-evaluate linked reviews even when the reference note itself is unchanged. */
export function readVerifiedMsaPaths(
  app: App, reference: TFile, frontmatter?: Record<string, unknown>,
  referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes,
): string[] {
  return readLinkedMsaPaths(app, reference, frontmatter, (path) =>
    isVerifiedMsaReview(app, path, reference.path, undefined, referenceFingerprints, evidenceHashes));
}

/**
 * Saved passes whose reference or source bytes cannot be confirmed (see
 * msaReviewState). Retained for review, never counted as verified.
 */
export function readUncheckedMsaPaths(
  app: App, reference: TFile, referenceFingerprints: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes,
): string[] {
  return readLinkedMsaPaths(app, reference, undefined, (path) =>
    msaReviewState(app, path, reference.path, undefined, referenceFingerprints, evidenceHashes) === "unchecked");
}

/**
 * Saved verdicts that are in neither `currentPaths` (from
 * readVerifiedMsaPaths and readUncheckedMsaPaths with the reference's
 * fingerprints): its bases or block changed, it moved, or the review predates
 * the current evidence rules. Their notes are left as written; each needs
 * Review again.
 */
export function readOutdatedMsaPaths(
  app: App, reference: TFile, currentPaths: readonly string[],
  referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes,
): string[] {
  return readLinkedMsaPaths(app, reference, undefined, (path) => {
    if (currentPaths.includes(path)) return false;
    const file = app.metadataCache.getFirstLinkpathDest?.(path, reference.path) ?? app.vault.getAbstractFileByPath?.(path);
    if (!isReviewFile(file)) return false;
    if (msaReviewVerdict(app, path, reference.path, referenceFingerprints, evidenceHashes) === "Verdict out of date") return true;
    if (referenceFingerprints || evidenceHashes) return false;
    const fields = app.metadataCache.getFileCache(file)?.frontmatter;
    if (fields) {
      const forRef = msaReviewRecords(fields).filter((record) => msaRecordReference(app, file.path, record) === reference.path);
      if (forRef.length) return forRef.some((record) => !!readFlatMsaSnapshot(record)?.status);
    }
    return !!readMsaVerificationSnapshot(app, file)?.status;
  });
}

/**
 * What one linked review says of its reference, in the words the Notebook and
 * the workbench share: "Verified over 96–161 (66 of 815 bp)" or "Verified"
 * (msaReviewState's rule), "Verified earlier", "Verdict out of date", "Warning
 * over …", or MSA_REVIEW_NO_VERDICT_LABEL. Null when it gives no verdict.
 */
export function msaReviewVerdict(
  app: App, msaPath: string, referencePath: string, referenceFingerprints?: () => ReadonlySet<string>,
  evidenceHashes?: SangerReviewEvidenceHashes, blockId?: string,
): string | null {
  const clean = msaPath.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].split("#")[0].trim();
  const file = app.metadataCache.getFirstLinkpathDest?.(clean, referencePath) ?? app.vault.getAbstractFileByPath?.(clean);
  if (!isReviewFile(file)) return null;
  const fields = app.metadataCache.getFileCache(file)?.frontmatter;
  if (!fields) return null;
  const state = msaReviewState(app, msaPath, referencePath, undefined, referenceFingerprints, evidenceHashes, blockId);
  let fm: Record<string, unknown> | undefined;
  if (blockId) {
    fm = msaReviewForBlock(fields, blockId);
  } else if (state) {
    const matching = msaReviewRecords(fields).filter(record =>
      reviewStateForRecord(app, file, record, referencePath, referenceFingerprints, evidenceHashes) === state);
    // A whole-reference match in the same note takes precedence over a narrower scoped block.
    fm = matching.find(record => !readFlatMsaSnapshot(record)?.reviewedSpan) ?? matching[0] ?? fields;
  } else {
    const forRef = msaReviewRecords(fields).filter(record => msaRecordReference(app, file.path, record) === referencePath);
    fm = forRef.find(hasRecordedMsaVerdict) ?? forRef[0] ?? fields;
  }
  if (!fm) return null;
  const snapshot = readFlatMsaSnapshot(fm);
  const saved = fm[`${MSA_REVIEW_PREFIX}status`];
  if (state === "unchecked") return "Verified earlier";
  if (!state && hasRecordedMsaVerdict(fm)) return "Verdict out of date";
  if (saved == null) {
    const hasPriorReview = fm === fields
      ? Boolean(fm["molbio-msa-reviewed-at"] || fm["molbio-msa-verified-at"] || readMsaVerificationSnapshot(app, file))
      : Boolean(snapshot);
    return hasPriorReview ? MSA_REVIEW_NO_VERDICT_LABEL : MSA_BUILT_NOT_REVIEWED_LABEL;
  }
  const status = state ?? snapshot?.status;
  if (!status) return null;
  const label = sangerScopedVerdict(status === "warning" && (snapshot?.unresolvedDifferences ?? snapshot?.variantCalls ?? 0) > 0
    ? "Differences found" : status[0].toUpperCase() + status.slice(1), snapshot?.reviewedSpan, snapshot?.reviewedReferenceLength);
  const outside = snapshot?.outsideSpanDifferences ?? 0;
  return label + (outside ? `; ${outside} difference${outside === 1 ? "" : "s"} outside the span` : "");
}

function readLinkedMsaPaths(
  app: App, reference: TFile, frontmatter: Record<string, unknown> | undefined, keep: (path: string) => boolean,
): string[] {
  return linkedMsaEntries(app, reference, frontmatter).map((entry) => entry.path).filter(keep);
}

/**
 * Append an MSA note path to a plasmid note's `verifications:`
 * frontmatter list. Symmetric counterpart to `writeVerificationRecord` for
 * the MSA flow: instead of overwriting a 13-key record, this helper appends
 * to a multi-value list with SET SEMANTICS (duplicate paths are never added).
 *
 * Why set semantics: a user can click Mark Verified on the same MSA multiple
 * times (open the viewer, close it, re-open, re-click). Without dedup the
 * list grows unbounded and the right-rail "Verified by N MSAs" badge would
 * lie. With dedup, repeated clicks are idempotent.
 *
 * Tolerates legacy frontmatter shapes:
 *   • missing key                → starts a fresh list `[msaPath]`
 *   • string singleton           → wraps to `[existing, msaPath]` (if distinct)
 *   • array of strings           → appends if not present
 *   • mixed types (non-strings)  → filtered out, the path-typed survivors are kept
 *
 * Always writes the canonical key (`verifications`) — does not duplicate to
 * the namespaced alias. Callers that want the alias mirrored can run
 * `projectCanonicalRelations` afterwards.
 */
export async function writeReverseVerificationLink(
  app: App,
  plasmidFile: TFile,
  msaPath: string,
  opts?: Pick<SafeProcessOptions, "expectedMtime" | "expectedRevision" | "assertCurrent">,
): Promise<void> {
  const trimmed = msaPath.trim();
  if (!trimmed) {
    throw new Error("writeReverseVerificationLink: msaPath is empty");
  }
  await safeProcessFrontMatter(app, plasmidFile, (fm) => {
    appendReverseVerificationLink(app, plasmidFile.path, fm, trimmed);
  }, opts);
}

function appendReverseVerificationLink(app: App, fromPath: string, fm: Record<string, unknown>, msaPath: string): void {
  const seen = new Set<string>();
  const next: string[] = [];
  // Walk every known alias so we don't drop entries that were written
  // under a legacy key spelling. (We only WRITE to the canonical key.)
  // An entry written as a wikilink is the same review as its plain path.
  for (const key of VERIFICATIONS_KEYS) {
    for (const path of verificationListEntries(app, fromPath, fm[key])) {
      const target = verificationTarget(app, path, fromPath);
      if (seen.has(target)) continue;
      seen.add(target);
      next.push(path);
    }
  }
  if (!seen.has(msaPath)) next.push(msaPath);
  fm[CANONICAL_VERIFICATIONS_KEY] = next;
}

/**
 * Write the forward-verification link on an MSA note. Sets
 * `built_against: <plasmidPath>` so the MSA carries a back-pointer to the
 * plasmid that was reviewed. Additional blocks retain their own references.
 *
 * Stamps `molbio-msa-reviewed-at`; only a verified snapshot also receives
 * `molbio-msa-verified-at`. A warning review must not create a positive link.
 *
 * Atomicity note: this is paired with `writeReverseVerificationLink` at the
 * Mark Verified call site. They are sequenced best-effort — if the second
 * write fails, the first is left in place (the UI surfaces the failure via
 * a notify.error so the user can retry). We do NOT attempt to roll back the
 * first write because Obsidian's processFrontMatter is itself non-
 * transactional across files; a partial state is recoverable on retry.
 */
function hasCurrentBoundMsaPass(snap: MsaVerificationSnapshot): boolean {
  if (snap.status !== "verified" || snap.evidenceVersion !== SANGER_MSA_REVIEW_EVIDENCE_VERSION || !snap.evidenceHash) {
    return false;
  }
  const nonNegInt = (n: number | undefined): boolean =>
    n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
  if (snap.ambiguousCalls !== 0 || (snap.unresolvedDifferences ?? 0) !== 0
    || typeof snap.variantCalls !== "number" || !Number.isSafeInteger(snap.variantCalls) || snap.variantCalls < 0
    || !nonNegInt(snap.unresolvedDifferences) || !nonNegInt(snap.acceptedDifferences)
    || !nonNegInt(snap.readErrors) || !nonNegInt(snap.outsideSpanDifferences)) {
    return false;
  }
  if (snap.variantCalls > 0 && !((snap.acceptedDifferences ?? 0) > 0
    || (!!snap.reviewedSpan && (snap.outsideSpanDifferences ?? 0) > 0))) {
    return false;
  }
  const scientificHash = /^(fnv1a64:[0-9a-f]{16}):[0-9a-f]{16}$/.exec(snap.evidenceHash)?.[1];
  return Boolean(scientificHash && computeSavedSangerReviewEvidenceHash(scientificHash, snap) === snap.evidenceHash);
}

/** True only when a sibling record carries a current, hash-bound passing verdict whose block and trace stats still match. */
export function isVerifiedSiblingRecord(
  app: App,
  msaPath: string,
  plasmidPath: string,
  record: Record<string, unknown>,
  liveBlockIds?: ReadonlySet<string>,
): boolean {
  if (msaRecordReference(app, msaPath, record) !== plasmidPath) return false;
  const snap = readFlatMsaSnapshot(record);
  if (!snap || !hasCurrentBoundMsaPass(snap)) return false;
  if (liveBlockIds && (!snap.blockId || !liveBlockIds.has(snap.blockId))) return false;
  for (const source of snap.reviewedSources ?? []) {
    if (source.kind === "text" && (source.path === msaPath || source.path === plasmidPath)) continue;
    const file = app.vault.getAbstractFileByPath(source.path);
    const stat = file && "stat" in file ? file.stat : null;
    if (!stat || typeof stat !== "object" || !("size" in stat) || stat.size !== source.size) return false;
  }
  return true;
}

interface ParsedSangerBlockMeta {
  blockId?: string;
  rawId?: string;
  hasExplicitBlockId: boolean;
  consensusOnly?: boolean;
  unparsed?: boolean;
  templateRefPath?: string;
  templateName?: string;
  readFileUses: ReadonlyMap<string, number>;
  readCount: number;
}

function countReadFileUses(paths: readonly string[]): Map<string, number> {
  const uses = new Map<string, number>();
  for (const path of paths) uses.set(path, (uses.get(path) ?? 0) + 1);
  return uses;
}

interface ExtractedMsaSectionFindings {
  blockId?: string;
  anchorTemplate?: string;
  totalReads?: number;
  differences: string[];
  omittedFindings?: number;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function stripWikiTarget(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("[[")
    ? trimmed.slice(2).replace(/\]\]$/, "").split("|")[0].split("#")[0].trim()
    : trimmed;
}

function resolveRelativeVaultPath(rawPath: string, fromPath?: string): string {
  const cleaned = stripWikiTarget(rawPath);
  if (!fromPath || (!cleaned.startsWith("./") && !cleaned.startsWith("../"))) return cleaned;
  const baseParts = fromPath.split("/").slice(0, -1);
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") baseParts.pop();
    else baseParts.push(seg);
  }
  return baseParts.join("/");
}

function resolveBlockLinkPath(rawPath: string, app?: App, msaPath?: string): string {
  const cleaned = resolveRelativeVaultPath(rawPath, msaPath);
  return app?.metadataCache?.getFirstLinkpathDest?.(cleaned, msaPath ?? "")?.path ?? cleaned;
}

function isInlineDnaTemplate(template: string, templateSource: string): boolean {
  if (!templateSource || !template || /[/.]/.test(template)) return false;
  const compact = template.replace(/\s+/g, "");
  return compact.length >= 10 && /^[ACGTUNRYSWKMBDHV]+$/i.test(compact);
}

function msaReviewSectionText(source: string): string | null {
  const start = "<!-- molbio:msa-review:start -->";
  const end = "<!-- molbio:msa-review:end -->";
  const masked = maskFencedCode(source);
  const startAt = masked.lastIndexOf(start);
  const endAt = startAt < 0 ? -1 : masked.indexOf(end, startAt + start.length);
  return endAt < 0 ? null : source.slice(startAt + start.length, endAt);
}

function extractPriorMsaReviewFindings(source: string): ExtractedMsaSectionFindings[] {
  const inner = msaReviewSectionText(source);
  return inner === null ? [] : msaReviewSectionFindings(inner);
}

function msaReviewSectionFindings(inner: string): ExtractedMsaSectionFindings[] {
  const sections: ExtractedMsaSectionFindings[] = [];
  let current: ExtractedMsaSectionFindings | null = null;
  let pastFindings = false;
  for (const rawLine of inner.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line === "### Reviewed alignment") {
      current = { differences: [] };
      sections.push(current);
      pastFindings = false;
      continue;
    }
    if (!current || !line.startsWith("- ")) continue;
    if (line.startsWith("- Block ")) {
      try {
        const parsed = JSON.parse(line.slice("- Block ".length));
        if (typeof parsed === "string" && parsed.trim()) current.blockId = parsed.trim();
      } catch { /* ignore malformed block header */ }
      continue;
    }
    if (line.startsWith("- Template: ")) {
      const m = /^- Template: (".+")\.$/.exec(line);
      if (m) {
        try {
          const parsed = JSON.parse(m[1]);
          if (typeof parsed === "string") current.anchorTemplate = parsed;
        } catch { /* ignore */ }
      }
      continue;
    }
    if (line.startsWith("- Reads: ")) {
      const m = /^- Reads: (\d+) total;/.exec(line);
      if (m) current.totalReads = Number(m[1]);
      continue;
    }
    if (
      line.startsWith("- Reference length:")
      || line.startsWith("- Reviewed spans:")
      || line.startsWith("- Reviewed sources:")
    ) {
      pastFindings = true;
      continue;
    }
    if (pastFindings) continue;
    const omittedMatch = /^- (\d+) additional findings; /.exec(line);
    if (omittedMatch) {
      current.omittedFindings = Number(omittedMatch[1]);
      continue;
    }
    if (
      line.startsWith("- Mean Phred")
      || line.startsWith("- Verdict:")
      || line.startsWith("- Reviewed span:")
      || line.startsWith("- Read errors:")
      || line.startsWith("- Differences:")
      || line.startsWith("- Accepted ")
      || line.startsWith("- Rejected ")
      || line.startsWith("- Read error ")
    ) {
      continue;
    }
    current.differences.push(line.slice(2));
  }
  return sections;
}

/**
 * Whether a person edited the generated review section, which the next write
 * replaces whole. `before` is the note as it was (a section unchanged since then
 * is fine) or the review this save wrote. Each block's part is rendered again
 * from its saved record. Findings are kept only in the text: another block's are
 * carried into the next write, this block's must be the ones it had.
 */
export function msaReviewSectionHandEdited(
  source: string, before: string | MsaVerificationSnapshot, blockId: string | undefined,
): boolean {
  const lines = (text: string): string => text.split(/\r?\n/).map(line => line.trimEnd()).join("\n").trim();
  const inner = msaReviewSectionText(source);
  const innerBefore = typeof before === "string" ? msaReviewSectionText(before) : msaSnapshotBody(before);
  if (inner === innerBefore) return false;
  if (inner === null) return true;
  const sections = msaReviewSectionFindings(inner);
  const records = msaReviewRecords(parseSourceFrontmatter(source).frontmatter ?? {})
    .flatMap(record => readMsaSnapshotFromRecord(record) ?? []);
  if (sections.length !== records.length) return true;
  let rest = lines(inner);
  for (const [index, record] of records.entries()) {
    const { differences, omittedFindings = 0 } = sections[index];
    // A review from before block ids gets one in its record, not in its section.
    const blockId = sections[index].blockId && record.blockId;
    const part = [false, true].map(outdated => lines(msaSnapshotBody({ ...record, blockId, differences, omittedFindings }, outdated)))
      .find(text => rest === text || rest.startsWith(`${text}\n\n`));
    if (part === undefined) return true;
    rest = rest.slice(part.length).trimStart();
  }
  const own = sections.find(section => section.blockId === blockId);
  const ownBefore = innerBefore === null ? undefined
    : msaReviewSectionFindings(innerBefore).find(section => section.blockId === blockId);
  return rest !== "" || Boolean(own && ownBefore && !sameStringList(own.differences, ownBefore.differences));
}

function parseSangerReviewBlockMetas(source: string, app?: App, msaPath?: string): ParsedSangerBlockMeta[] {
  const slices = extractWorkbenchMsaBlockSlices(source).filter(block => block.kind === "molbio-sanger-msa");
  const raw = slices.map(slice => {
    try {
      const doc = parseDocument(slice.body, { uniqueKeys: true, logLevel: "silent" });
      if (
        doc.errors.length > 0
        || doc.warnings.some(w => w.code !== "BAD_INDENT" && w.code !== "BAD_ALIAS")
      ) {
        return { hasExplicitBlockId: false, unparsed: true, readFileUses: new Map<string, number>(), readCount: 0 };
      }
      const parsed = doc.toJS() as {
        blockId?: unknown;
        buildAttemptId?: unknown;
        templateReference?: { path?: unknown };
        templateOrigin?: { sourcePaths?: unknown };
        template?: unknown;
        templateSource?: unknown;
        templateName?: unknown;
        options?: { consensusOnly?: unknown };
        reads?: unknown;
      } | null;
      if (!parsed || typeof parsed !== "object") {
        return {
          id: computeVaultRevision("[]"),
          hasExplicitBlockId: false,
          unparsed: true,
          readFileUses: new Map<string, number>(),
          readCount: 0,
        };
      }
      const explicit = [parsed.blockId, parsed.buildAttemptId]
        .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
      const reads = Array.isArray(parsed.reads) ? parsed.reads : [];
      const readFileUses = countReadFileUses(reads
        .map(read => read && typeof read === "object" && typeof (read as { file?: unknown }).file === "string"
          ? resolveBlockLinkPath((read as { file: string }).file, app, msaPath) : "")
        .filter(Boolean));
      const id = explicit ?? computeVaultRevision(JSON.stringify(parsed.reads ?? []));
      const consensusOnly = Boolean(parsed.options && typeof parsed.options === "object" && parsed.options.consensusOnly === true);
      const rawTemplate = !consensusOnly && typeof parsed.template === "string" ? parsed.template.trim() : "";
      const rawTemplateSource = typeof parsed.templateSource === "string" ? parsed.templateSource.trim() : "";
      const templateStr = isInlineDnaTemplate(rawTemplate, rawTemplateSource) ? "" : rawTemplate;
      const unlinkedTemplate = templateStr ? stripWikiTarget(templateStr) : "";
      const originPaths = !consensusOnly && Array.isArray(parsed.templateOrigin?.sourcePaths)
        ? parsed.templateOrigin.sourcePaths
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .map(p => resolveBlockLinkPath(p, app, msaPath))
        : [];
      let templateRefPath: string | undefined;
      if (!consensusOnly) {
        if (typeof parsed.templateReference?.path === "string" && parsed.templateReference.path.trim()) {
          templateRefPath = resolveBlockLinkPath(parsed.templateReference.path, app, msaPath);
        } else if (unlinkedTemplate) {
          const normalized = resolveRelativeVaultPath(unlinkedTemplate, msaPath);
          const resolved = app?.metadataCache?.getFirstLinkpathDest?.(normalized, msaPath ?? "")?.path;
          if (resolved) {
            templateRefPath = resolved;
          } else if (normalized.includes("/") || /\.(?:md|ab1|abi|fa|fasta|fna)$/i.test(normalized)) {
            templateRefPath = /\.[a-z0-9]+$/i.test(normalized) ? normalized : `${normalized}.md`;
          }
        } else if (originPaths.length === 1) {
          templateRefPath = originPaths[0];
        }
      }
      const explicitTemplateName = !consensusOnly && typeof parsed.templateName === "string" && parsed.templateName.trim()
        ? parsed.templateName.trim() : undefined;
      const templateName = explicitTemplateName ?? (!consensusOnly && unlinkedTemplate && !templateRefPath ? unlinkedTemplate : undefined);
      return { id, hasExplicitBlockId: !!explicit, consensusOnly, templateRefPath, templateName, readFileUses, readCount: reads.length };
    } catch {
      return { hasExplicitBlockId: false, unparsed: true, readFileUses: new Map<string, number>(), readCount: 0 };
    }
  });
  const counts = new Map<string, number>();
  for (const item of raw) if (item.id) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  return raw.map((item, index) => ({
    blockId: item.id && counts.get(item.id)! > 1
      ? computeVaultRevision(JSON.stringify([item.id, index, counts.get(item.id)])) : item.id,
    rawId: item.id,
    hasExplicitBlockId: item.hasExplicitBlockId,
    consensusOnly: item.consensusOnly,
    unparsed: item.unparsed,
    templateRefPath: item.templateRefPath,
    templateName: item.templateName,
    readFileUses: item.readFileUses,
    readCount: item.readCount,
  }));
}

function matchUnclaimedSiblingBlock(
  app: App,
  msaPath: string,
  record: Record<string, unknown>,
  allRecords: readonly Record<string, unknown>[],
  currentBlockId: string,
  currentRefPath: string,
  currentSnapshot: MsaVerificationSnapshot,
  blocks: readonly ParsedSangerBlockMeta[] | null,
  liveBlockIds?: ReadonlySet<string>,
  claimedUnclaimedIndices?: Set<number>,
): { keep: boolean; stampBlockId?: string } {
  const legacy = readMsaSnapshotFromRecord(record);
  if (!legacy) return { keep: false };
  const legacyRef = msaRecordReference(app, msaPath, record);
  const reviewReadPaths = (sources: readonly SangerSourceRevision[] | undefined, refPath: string | null) =>
    [...new Set((sources ?? [])
      .filter(item => item.path !== msaPath && item.path !== refPath)
      .map(item => item.path))].sort();
  const legacyReads = reviewReadPaths(legacy.reviewedSources, legacyRef);
  const currentReads = reviewReadPaths(currentSnapshot.reviewedSources, currentRefPath);
  const currentMatchesLegacy = (!legacyRef || legacyRef === currentRefPath)
    && legacy.totalReads === currentSnapshot.totalReads
    && (legacyReads.length === 0 || sameStringList(currentReads, legacyReads));
  if (!blocks) return { keep: !currentMatchesLegacy };

  const claimedIds = new Set<string>([currentBlockId]);
  for (const existing of allRecords) {
    const id = asString(existing[MSA_REVIEW_PREFIX + "block-id"]);
    if (id && (!liveBlockIds || liveBlockIds.has(id))) claimedIds.add(id);
  }
  const otherUnclaimed = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block, index }) =>
      block.blockId !== currentBlockId
      && (!block.blockId || !claimedIds.has(block.blockId))
      && !claimedUnclaimedIndices?.has(index));
  if (otherUnclaimed.length === 0) return { keep: false };

  const normalizeName = (s: string) =>
    stripWikiTarget(s).replace(/\.md$/i, "").toLowerCase();
  const legacyBase = legacyRef ? normalizeName(legacyRef.split("/").pop() ?? legacyRef) : undefined;
  const legacyAnchor = legacy.anchorTemplate ? normalizeName(legacy.anchorTemplate) : undefined;
  const refMatchesLegacy = (block: ParsedSangerBlockMeta): boolean => {
    if (block.consensusOnly || block.unparsed) return false;
    if (!legacyRef) return Boolean(block.templateRefPath || block.templateName);
    if (block.templateRefPath) {
      const resolvedBlockRef = app.metadataCache?.getFirstLinkpathDest?.(block.templateRefPath, msaPath)?.path ?? block.templateRefPath;
      if (
        block.templateRefPath === legacyRef
        || resolvedBlockRef === legacyRef
        || block.templateRefPath.replace(/\.md$/i, "") === legacyRef.replace(/\.md$/i, "")
        || resolvedBlockRef.replace(/\.md$/i, "") === legacyRef.replace(/\.md$/i, "")
      ) return true;
      if (!block.templateRefPath.includes("/") && legacyBase && normalizeName(block.templateRefPath) === legacyBase) return true;
    }
    if (block.templateName) {
      const blockName = normalizeName(block.templateName);
      if ((legacyBase && blockName === legacyBase) || (legacyAnchor && blockName === legacyAnchor)) return true;
    }
    return false;
  };
  // The review may name its own note by an earlier path. No read is a note.
  const reviewedReads = legacyReads.filter(path => !/\.md$/i.test(path));
  const named = (legacy.reviewedSources ?? []).map(item => item.path).filter(path => reviewedReads.includes(path));
  // Only a complete inventory distinguishes a replaced occurrence from an unrecorded read.
  const reviewedUses = named.length === legacy.totalReads ? countReadFileUses(named) : undefined;
  const sameUses = (block: ParsedSangerBlockMeta, path: string, candidate = path): boolean =>
    !reviewedUses || reviewedUses.get(path) === block.readFileUses.get(candidate);
  const blockMatchesLegacy = (block: ParsedSangerBlockMeta): boolean =>
    refMatchesLegacy(block)
    && block.readCount === legacy.totalReads
    && (legacyReads.length === 0 || (block.readFileUses.size === legacyReads.length
      && legacyReads.every(path => block.readFileUses.has(path) && sameUses(block, path))));

  const recordId = asString(record[MSA_REVIEW_PREFIX + "block-id"]);
  const isDerivedId = Boolean(recordId && isVaultRevision(recordId));
  let match: { block: ParsedSangerBlockMeta; index: number } | undefined;
  let uniqueExact = false;

  // 1. Disambiguated duplicate block: rawId still matches the original saved block-id.
  if (recordId) {
    match = otherUnclaimed.find(({ block }) => block.rawId === recordId);
  }
  // 2. Exact reference + read inventory match (for legacy id-less records, derived IDs
  // that gained an explicit blockId, or an id-less block whose read list metadata changed).
  if (!match) {
    const exactMatches = !recordId || isDerivedId
      ? otherUnclaimed.filter(({ block }) => blockMatchesLegacy(block))
      : otherUnclaimed.filter(({ block }) => !block.hasExplicitBlockId && blockMatchesLegacy(block));
    if (exactMatches.length > 0) {
      match = exactMatches[0];
      uniqueExact = exactMatches.length === 1;
    }
  }
  // 3. Unclaimed id-less block with matching reference and read count whose reviewed traces
  // were only renamed before an unrelated block was saved. A rename leaves no file at the
  // recorded path and one of the recorded size at the new path; other reads end the review.
  const readsOnlyRenamed = (block: ParsedSangerBlockMeta): boolean => {
    const added = [...block.readFileUses.keys()].filter(path => !reviewedReads.includes(path));
    const onlyRenamed = reviewedReads.every(path => {
      if (block.readFileUses.has(path)) return sameUses(block, path);
      if (app.vault.getAbstractFileByPath(path)) return false;
      const recorded = legacy.reviewedSources?.find(item => item.path === path);
      const at = added.findIndex(candidate => {
        const file = app.vault.getAbstractFileByPath(candidate);
        return isReviewFile(file) && file.stat?.size === recorded?.size && sameUses(block, path, candidate);
      });
      if (at < 0) return false;
      added.splice(at, 1);
      return true;
    });
    // A trace reviewed twice may have been replaced once. Only reads the review names no
    // file for (pasted bases, or the reference itself) can account for another path.
    return onlyRenamed && (added.length === 0 || added.length <= legacy.totalReads - named.length);
  };
  if (!match && (!recordId || isDerivedId)) {
    match = otherUnclaimed.find(({ block }) =>
      !block.hasExplicitBlockId && refMatchesLegacy(block) && block.readCount === legacy.totalReads
      && readsOnlyRenamed(block));
  }
  if (!match) return { keep: false };
  claimedUnclaimedIndices?.add(match.index);
  const canStampId = !recordId
    && uniqueExact
    && Boolean(match.block.blockId)
    && !(legacy.evidenceVersion === SANGER_MSA_REVIEW_EVIDENCE_VERSION && legacy.evidenceHash);
  return { keep: true, ...(canStampId ? { stampBlockId: match.block.blockId } : {}) };
}

export async function writeMsaBuiltAgainst(
  app: App,
  msaFile: TFile,
  plasmidPath: string,
  opts?: {
    expectedMtime?: number;
    expectedRevision?: SafeProcessOptions["expectedRevision"];
    assertCurrent?: () => void;
    verifiedAt?: string;
    /**
     * Capture read quality at verification time for consumers of the MSA note.
     * Omitting this field preserves the existing snapshot. Construction uses
     * the separate `writeMsaBuiltAgainstAtConstruction` writer.
     */
    snapshot?: MsaVerificationSnapshot;
    multipleBlocks?: boolean;
    /** Sibling block IDs whose live review evidence has already been verified. */
    verifiedSiblingBlockIds?: ReadonlySet<string>;
    /** Mark the current snapshot out of date when its sources changed during commit. */
    currentSnapshotOutdated?: boolean;
    /** Pre-save signature of the target block's review record across top-level and sibling slots. */
    expectedOwnBlockRecordSignature?: string;
  },
): Promise<void> {
  const trimmed = plasmidPath.trim();
  if (!trimmed) {
    throw new Error("writeMsaBuiltAgainst: plasmidPath is empty");
  }
  const verifiedAt = opts?.verifiedAt ?? new Date().toISOString();
  const verifiedSiblings = opts?.verifiedSiblingBlockIds;
  let siblings: Record<string, unknown>[] = [];
  let priorFindings: ExtractedMsaSectionFindings[] = [];
  let liveBlockIds: ReadonlySet<string> | undefined;
  const isLiveVerifiedSibling = (record: Record<string, unknown>, targetRef?: string): boolean => {
    const ref = targetRef ?? msaRecordReference(app, msaFile.path, record);
    const id = asString(record[MSA_REVIEW_PREFIX + "block-id"]);
    return Boolean(ref && id && verifiedSiblings?.has(id))
      && isVerifiedSiblingRecord(app, msaFile.path, ref!, record, liveBlockIds);
  };
  await writeFrontmatterAndReview(app, msaFile, (fm, source) => {
    priorFindings = source ? extractPriorMsaReviewFindings(source) : [];
    const priorTopReviewedAt = asIsoString(fm[MSA_REVIEW_PREFIX + "reviewed-at"]) ?? asIsoString(fm["molbio-msa-reviewed-at"]);
    const priorTopVerifiedAt = asIsoString(fm[MSA_REVIEW_PREFIX + "verified-at"]) ?? asIsoString(fm["molbio-msa-verified-at"]);
    const priorNoteVerifiedAt = asIsoString(fm["molbio-msa-verified-at"]);
    const blocks = source ? parseSangerReviewBlockMetas(source, app, msaFile.path) : null;
    liveBlockIds = blocks
      ? new Set(blocks.map(block => block.blockId).filter((id): id is string => Boolean(id)))
      : undefined;
    const allRecords = msaReviewRecords(fm);
    const multiple = blocks ? blocks.length > 1
      : opts?.multipleBlocks || allRecords.length > 1;
    if (
      opts?.expectedOwnBlockRecordSignature !== undefined
      && opts.snapshot?.blockId
      && serializeMsaBlockReviewRecord(fm, opts.snapshot.blockId, multiple, app, msaFile.path) !== opts.expectedOwnBlockRecordSignature
    ) {
      throw new AtomicVaultTextConflictError(msaFile.path);
    }
    const claimedUnclaimedIndices = new Set<number>();
    siblings = [];
    if (opts?.snapshot?.blockId && multiple) {
      for (const record of allRecords) {
        const id = asString(record[MSA_REVIEW_PREFIX + "block-id"]);
        let keep = false;
        let stampBlockId: string | undefined;
        if (id && (!liveBlockIds || liveBlockIds.has(id))) {
          keep = id !== opts.snapshot.blockId;
        } else {
          const matched = matchUnclaimedSiblingBlock(
            app, msaFile.path, record, allRecords, opts.snapshot.blockId, trimmed, opts.snapshot, blocks, liveBlockIds, claimedUnclaimedIndices,
          );
          keep = matched.keep;
          stampBlockId = matched.stampBlockId;
        }
        if (!keep) continue;
        const copy: Record<string, unknown> = { ...record };
        const reference = msaRecordReference(app, msaFile.path, copy);
        if (reference) copy[CANONICAL_BUILT_AGAINST_KEY] = reference;
        if (stampBlockId && !copy[MSA_REVIEW_PREFIX + "block-id"]) {
          copy[MSA_REVIEW_PREFIX + "block-id"] = stampBlockId;
        }
        if (record === fm) {
          if (!asIsoString(copy[MSA_REVIEW_PREFIX + "reviewed-at"]) && priorTopReviewedAt) {
            copy[MSA_REVIEW_PREFIX + "reviewed-at"] = priorTopReviewedAt;
          }
          if (!asIsoString(copy[MSA_REVIEW_PREFIX + "verified-at"]) && priorTopVerifiedAt
            && readMsaSnapshotFromRecord(copy)?.status === "verified") {
            copy[MSA_REVIEW_PREFIX + "verified-at"] = priorTopVerifiedAt;
          }
        }
        siblings.push(copy);
      }
    }
    for (const key of BUILT_AGAINST_KEYS) {
      if (key !== CANONICAL_BUILT_AGAINST_KEY) delete fm[key];
    }
    fm[CANONICAL_BUILT_AGAINST_KEY] = trimmed;
    // An MSA may live in its reference note. Both directions then belong to
    // this one transaction; a second write would conflict with our own hash.
    const currentVerified = Boolean(opts?.snapshot && !opts.currentSnapshotOutdated && hasCurrentBoundMsaPass(opts.snapshot));
    const hasSelfVerifiedSibling = siblings.some(record => isLiveVerifiedSibling(record, msaFile.path));
    if (msaFile.path === trimmed) {
      if (currentVerified || hasSelfVerifiedSibling) {
        appendReverseVerificationLink(app, msaFile.path, fm, msaFile.path);
      } else removeReverseVerificationFromFrontmatter(app, msaFile.path, fm, msaFile.path);
    } else if (!hasSelfVerifiedSibling && VERIFICATIONS_KEYS.some(key =>
      verificationListEntries(app, msaFile.path, fm[key]).some(entry => verificationTarget(app, entry, msaFile.path) === msaFile.path))) {
      removeReverseVerificationFromFrontmatter(app, msaFile.path, fm, msaFile.path);
    }
    fm["molbio-msa-reviewed-at"] = verifiedAt;
    const liveVerifiedSiblings = siblings.filter(record => isLiveVerifiedSibling(record));
    if (currentVerified) {
      fm["molbio-msa-verified-at"] = verifiedAt;
    } else if (liveVerifiedSiblings.length > 0) {
      const siblingVerifiedAt = liveVerifiedSiblings
        .map(record => asIsoString(record[MSA_REVIEW_PREFIX + "verified-at"]))
        .filter((v): v is string => Boolean(v))
        .sort()
        .at(-1)
        ?? priorNoteVerifiedAt
        ?? liveVerifiedSiblings
          .map(record => asIsoString(record[MSA_REVIEW_PREFIX + "reviewed-at"]))
          .filter((v): v is string => Boolean(v))
          .sort()
          .at(-1)
        ?? verifiedAt;
      fm["molbio-msa-verified-at"] = siblingVerifiedAt;
    } else {
      delete fm["molbio-msa-verified-at"];
    }
    if (opts?.snapshot) {
      for (const key of MSA_VERIFICATION_SNAPSHOT_KEYS) delete fm[key];
      clearFlatFields(fm, [MSA_REVIEW_PREFIX]);
      Object.assign(fm, serializeFlatSnapshot(opts.snapshot));
      fm[MSA_REVIEW_PREFIX + "reviewed-at"] = verifiedAt;
      if (currentVerified) fm[MSA_REVIEW_PREFIX + "verified-at"] = verifiedAt;
      siblings.forEach((record, index) => {
        const prefix = MSA_REVIEW_PREFIX + "block-" + (index + 1) + "-";
        if (record[CANONICAL_BUILT_AGAINST_KEY]) fm[prefix + "reference-path"] = record[CANONICAL_BUILT_AGAINST_KEY];
        const sourceRecord = readFlatMsaSnapshot(record)
          ? record
          : (() => {
              const legacy = readMsaSnapshotFromRecord(record);
              if (!legacy) return record;
              const serialized = serializeFlatSnapshot(legacy);
              const stampedId = asString(record[MSA_REVIEW_PREFIX + "block-id"]);
              if (stampedId && !serialized[MSA_REVIEW_PREFIX + "block-id"]) {
                serialized[MSA_REVIEW_PREFIX + "block-id"] = stampedId;
              }
              const reviewedAt = asIsoString(record[MSA_REVIEW_PREFIX + "reviewed-at"]);
              if (reviewedAt) serialized[MSA_REVIEW_PREFIX + "reviewed-at"] = reviewedAt;
              const siblingVerifiedAt = asIsoString(record[MSA_REVIEW_PREFIX + "verified-at"]);
              if (siblingVerifiedAt) serialized[MSA_REVIEW_PREFIX + "verified-at"] = siblingVerifiedAt;
              return serialized;
            })();
        for (const [key, value] of Object.entries(sourceRecord)) {
          if (key.startsWith(MSA_REVIEW_PREFIX) && !/^molbio-msa-review-block-\d+-/.test(key)) {
            fm[prefix + key.slice(MSA_REVIEW_PREFIX.length)] = value;
          }
        }
      });
    }
  }, "msa-review", opts?.snapshot ? () => {
    const usedSections = new Set<number>();
    const matchPriorSection = (saved: MsaVerificationSnapshot): ExtractedMsaSectionFindings | undefined => {
      if (saved.blockId) {
        const idx = priorFindings.findIndex((sec, i) => !usedSections.has(i) && sec.blockId === saved.blockId);
        if (idx >= 0) {
          usedSections.add(idx);
          return priorFindings[idx];
        }
      }
      const candidates = priorFindings
        .map((sec, i) => ({ sec, i }))
        .filter(({ sec, i }) => !usedSections.has(i)
          && !sec.blockId
          && sec.anchorTemplate === saved.anchorTemplate
          && sec.totalReads === saved.totalReads);
      if (candidates.length === 1) {
        usedSections.add(candidates[0].i);
        return candidates[0].sec;
      }
      return undefined;
    };
    return [
      msaSnapshotBody(opts.snapshot!, Boolean(opts.currentSnapshotOutdated)),
      ...siblings.flatMap(record => {
        const saved = readMsaSnapshotFromRecord(record);
        if (!saved) return [];
        const prior = matchPriorSection(saved);
        const enriched = prior && (prior.differences.length > 0 || prior.omittedFindings !== undefined)
          ? {
              ...saved,
              ...(prior.differences.length > 0 ? { differences: prior.differences } : {}),
              omittedFindings: prior.omittedFindings ?? 0,
            }
          : saved;
        return [msaSnapshotBody(enriched, enriched.status === "verified" && !isLiveVerifiedSibling(record))];
      }),
    ].join("\n\n");
  } : null,
  { expectedMtime: opts?.expectedMtime, expectedRevision: opts?.expectedRevision, assertCurrent: opts?.assertCurrent });
}

// ────────────────────────────────────────────────────────────────────────────
// MSA verification snapshot
//
// The snapshot records what the reads looked like when this MSA verified a
// plasmid. New notes use scalar molbio-msa-review-* Properties and a readable
// body section. The reader also accepts the former nested snapshot object.
//
// Determinism: the snapshot is a pure function of (reads, template), so
// repeated calls with the same inputs produce byte-identical YAML — useful
// for tests + diff-friendly vault history.
// ────────────────────────────────────────────────────────────────────────────

export interface MsaVerificationSnapshot {
  blockId?: string;
  /**
   * All loaded/reviewed read inputs at verification time. This deliberately
   * includes accepted, weak, unaligned, and hidden reads; use the explicit
   * confidence counters below for the evidence-bearing subset.
   */
  totalReads: number;
  /** Sum of per-read called-sequence lengths in bp. */
  totalBp: number;
  /**
   * Mean Phred quality per read, in the same order as `doc.reads`. Reads
   * with no quality data contribute -1 (mirroring the SangerRead.quality
   * sentinel). Stored as integers (rounded mean).
   */
  meanQualityPerRead: number[];
  /** Count of reads whose mean Phred ≥ 20 (excluding -1 sentinels). */
  readsAboveQ20: number;
  /** Anchor template basename / display name at snapshot time. */
  anchorTemplate: string;
  /** Visible reads accepted as sequence-confirmation evidence. */
  acceptedReads: number;
  /** Visible local hits retained for inspection but excluded from consensus. */
  weakReads: number;
  /** Visible reads with no meaningful template alignment. */
  unalignedReads: number;
  /** Reads deliberately hidden from the review at verification time. */
  hiddenReads: number;
  /** Human-readable confidence summary persisted with the evidence. */
  alignmentSummary: string;
  /** Missing in older snapshots: those reviews cannot establish verification. */
  status?: MolBioVerificationStatus;
  variantCalls?: number;
  ambiguousCalls?: number;
  differences?: string[];
  omittedFindings?: number;
  /** Accepted difference sites, and difference calls left unaccepted. */
  acceptedDifferences?: number;
  readErrors?: number;
  unresolvedDifferences?: number;
  differenceDecisions?: SangerDifferenceDecision[];
  reviewedSpan?: SangerReviewedSpan;
  reviewedFeature?: SangerReviewedFeature;
  reviewedSpanLabel?: string;
  outsideSpanDifferences?: number;
  /** Version of the evidence-material contract used for freshness checks. */
  evidenceVersion?: number;
  /** Deterministic hash binding template/read/alignment evidence to the saved verdict and scope. */
  evidenceHash?: string;
  /** Exact source revisions used for the reviewed alignment. */
  reviewedSources?: SangerSourceRevision[];
  reviewedReferenceLength?: number;
  reviewedReferenceSpans?: Array<{ start: number; end: number }>;
  /** The reference half of the evidence hash, so Connections can tell it changed. */
  reviewedReferenceFingerprint?: string;
}

/**
 * Compute a deterministic snapshot from MSA read + template data.
 *
 * Pure function, no Obsidian dependencies — easily testable. Used by the
 * Mark Verified click handler in `sanger-msa/index.ts`.
 *
 * @param reads — must expose { quality: number[], sequence: string }.
 *   This is the shape both `SangerRead` and any test fixture can supply
 *   without dragging in viewer types.
 * @param anchorTemplate — basename / display name of the anchor plasmid.
 */
export function computeMsaVerificationSnapshot(
  reads: ReadonlyArray<{
    quality: readonly number[];
    sequence: string;
    confidence?: "accepted" | "weak" | "unaligned";
    hidden?: boolean;
  }>,
  anchorTemplate: string,
  evidence?: { version: number; hash: string },
): MsaVerificationSnapshot {
  let totalBp = 0;
  let readsAboveQ20 = 0;
  let acceptedReads = 0;
  let weakReads = 0;
  let unalignedReads = 0;
  let hiddenReads = 0;
  const meanQualityPerRead: number[] = [];
  for (const read of reads) {
    totalBp += read.sequence.length;
    let sum = 0;
    let count = 0;
    for (const q of read.quality) {
      if (q >= 0) { sum += q; count++; }
    }
    const mean = count === 0 ? -1 : Math.round(sum / count);
    meanQualityPerRead.push(mean);
    if (mean >= 20) readsAboveQ20++;
    if (read.hidden) {
      hiddenReads++;
      // Hidden reads remain in totalReads/quality provenance but did not take
      // part in the review decision, consensus, or verification gate.
      continue;
    }
    // Historical callers predate explicit confidence. Preserve their former
    // "all supplied reads were aligned" semantics while current MSA callers
    // always provide the explicit classification.
    const confidence = read.confidence ?? "accepted";
    if (confidence === "accepted") acceptedReads++;
    else if (confidence === "weak") weakReads++;
    else unalignedReads++;
  }
  const alignmentSummary =
    `${acceptedReads} accepted, ${weakReads} weak, ${unalignedReads} unaligned`
    + (hiddenReads > 0 ? `, ${hiddenReads} hidden/excluded` : "");
  return {
    totalReads: reads.length,
    totalBp,
    meanQualityPerRead,
    readsAboveQ20,
    anchorTemplate,
    acceptedReads,
    weakReads,
    unalignedReads,
    hiddenReads,
    alignmentSummary,
    ...(evidence && Number.isInteger(evidence.version) && evidence.version > 0
      ? { evidenceVersion: evidence.version }
      : {}),
    ...(evidence?.hash.trim() ? { evidenceHash: evidence.hash.trim() } : {}),
  };
}

/**
 * Keep every Property scalar while retaining the complete review record for
 * synchronous freshness checks. The body section presents the same evidence.
 */
function serializeFlatSnapshot(s: MsaVerificationSnapshot): Record<string, unknown> {
  const fm: Record<string, unknown> = {
    [CANONICAL_MSA_VERIFICATION_SNAPSHOT_KEY]: `${s.totalReads} reads`,
    [`${MSA_REVIEW_PREFIX}total-reads`]: s.totalReads,
    [`${MSA_REVIEW_PREFIX}total-bp`]: s.totalBp,
    [`${MSA_REVIEW_PREFIX}mean-quality-per-read`]: s.meanQualityPerRead.map(q => q < 0 ? "" : q).join(", "),
    [`${MSA_REVIEW_PREFIX}reads-above-q20`]: s.readsAboveQ20,
    [`${MSA_REVIEW_PREFIX}anchor-template`]: s.anchorTemplate,
    [`${MSA_REVIEW_PREFIX}accepted-reads`]: s.acceptedReads,
    [`${MSA_REVIEW_PREFIX}weak-reads`]: s.weakReads,
    [`${MSA_REVIEW_PREFIX}unaligned-reads`]: s.unalignedReads,
    [`${MSA_REVIEW_PREFIX}hidden-reads`]: s.hiddenReads,
    [`${MSA_REVIEW_PREFIX}alignment-summary`]: s.alignmentSummary,
  };
  if (s.blockId) fm[`${MSA_REVIEW_PREFIX}block-id`] = s.blockId;
  if (s.status) fm[`${MSA_REVIEW_PREFIX}status`] = s.status;
  if (s.variantCalls !== undefined) fm[`${MSA_REVIEW_PREFIX}differences`] = s.variantCalls;
  if (s.ambiguousCalls !== undefined) fm[`${MSA_REVIEW_PREFIX}ambiguous-calls`] = s.ambiguousCalls;
  if (s.readErrors !== undefined) fm[`${MSA_REVIEW_PREFIX}read-errors`] = s.readErrors;
  if (s.acceptedDifferences !== undefined) fm[`${MSA_REVIEW_PREFIX}accepted-differences`] = s.acceptedDifferences;
  if (s.unresolvedDifferences !== undefined) fm[`${MSA_REVIEW_PREFIX}unresolved-differences`] = s.unresolvedDifferences;
  if (s.reviewedFeature) fm[`${MSA_REVIEW_PREFIX}reviewed-feature`] = reviewedFeatureKey(s.reviewedFeature);
  if (s.reviewedSpanLabel) fm[`${MSA_REVIEW_PREFIX}reviewed-span-label`] = s.reviewedSpanLabel;
  if (s.outsideSpanDifferences !== undefined) fm[`${MSA_REVIEW_PREFIX}outside-span-differences`] = s.outsideSpanDifferences;
  if (s.reviewedSpan) fm[`${MSA_REVIEW_PREFIX}reviewed-span`] = `${s.reviewedSpan.start}..${s.reviewedSpan.end}`;
  writeFlatDecisions(fm, MSA_REVIEW_PREFIX, s.differenceDecisions);
  if (s.evidenceVersion !== undefined) fm[`${MSA_REVIEW_PREFIX}evidence-version`] = s.evidenceVersion;
  if (s.evidenceHash) fm[`${MSA_REVIEW_PREFIX}evidence-hash`] = s.evidenceHash;
  if (s.reviewedSources) writeFlatSources(fm, MSA_REVIEW_PREFIX, s.reviewedSources);
  if (s.reviewedReferenceLength !== undefined) fm[`${MSA_REVIEW_PREFIX}reviewed-reference-length`] = s.reviewedReferenceLength;
  if (s.reviewedReferenceFingerprint) fm[`${MSA_REVIEW_PREFIX}reference-fingerprint`] = s.reviewedReferenceFingerprint;
  if (s.reviewedReferenceSpans) {
    fm[`${MSA_REVIEW_PREFIX}reviewed-reference-spans`] = s.reviewedReferenceSpans.map((span) => `${span.start}..${span.end}`).join(", ");
  }
  return fm;
}

const DECISION_FIELDS = ["key", "decision", "by", "at", "reason"] as const;

function writeFlatDecisions(fm: Record<string, unknown>, prefix: string, decisions?: readonly SangerDifferenceDecision[]): void {
  if (!decisions?.length) return;
  fm[`${prefix}decisions`] = decisions.length;
  decisions.forEach((d, index) => {
    for (const field of DECISION_FIELDS) {
      const value = field === "reason" ? d.reason?.trim() || undefined : d[field];
      if (value !== undefined) fm[`${prefix}decision-${index + 1}-${field}`] = value;
    }
  });
}

function readFlatDecisions(fm: Record<string, unknown>, prefix = MSA_REVIEW_PREFIX): SangerDifferenceDecision[] | undefined {
  const count = asNumber(fm[`${prefix}decisions`]);
  if (count === undefined) return undefined;
  const out: SangerDifferenceDecision[] = [];
  const limit = Math.min(count, Object.keys(fm).length);
  for (let index = 1; index <= limit; index++) {
    const field = (name: string): string | undefined => {
      const value = fm[`${prefix}decision-${index}-${name}`];
      // A YAML reader may turn an unquoted ISO time into a Date.
      return value instanceof Date ? value.toISOString() : asString(value);
    };
    const key = field("key"), decision = field("decision"), by = field("by"), at = field("at"), reason = field("reason")?.trim() || undefined;
    if (!key || (decision !== "accepted" && decision !== "rejected" && decision !== "read-error") || !by || !at) continue;
    out.push({ key, decision, by, at, ...(reason ? { reason } : {}) });
  }
  return out;
}

function msaSnapshotBody(s: MsaVerificationSnapshot, outdated = false): string {
  const lines = ["### Reviewed alignment", ...(s.blockId ? ["- Block " + JSON.stringify(s.blockId)] : []), `- Template: ${JSON.stringify(s.anchorTemplate)}.`,
    `- Reads: ${s.totalReads} total; ${s.alignmentSummary}.`,
    `- Mean Phred quality by read: ${s.meanQualityPerRead.map(q => q < 0 ? "—" : q).join(", ")}.`];
  if (s.status) {
    const verdict = sangerVerdictLabel(s.status, s.unresolvedDifferences ?? s.variantCalls ?? 0, s.acceptedDifferences ?? 0, s);
    lines.push(s.status === "verified" && (outdated || !hasCurrentBoundMsaPass(s))
      ? `- Verdict: Verdict out of date (previously ${verdict}; review again).`
      : `- Verdict: ${verdict}.`);
  }
  if (s.reviewedSpan) lines.push(`- Reviewed span: reference ${s.reviewedSpan.start}–${s.reviewedSpan.end}.`);
  if (s.readErrors) lines.push(`- Read errors: ${s.readErrors}; not counted as clone differences.`);
  if (s.variantCalls !== undefined) lines.push(`- Differences: ${s.variantCalls}; ambiguous calls: ${s.ambiguousCalls ?? 0}.`);
  for (const d of s.differenceDecisions ?? []) {
    lines.push(`- ${d.decision === "accepted" ? "Accepted" : d.decision === "rejected" ? "Rejected" : "Read error"} ${d.key} (${d.by}, ${d.at})${d.reason ? `: ${d.reason.replace(/[\r\n]/g, " ")}` : ""}.`);
  }
  for (const difference of s.differences ?? []) lines.push(`- ${difference.replace(/[\r\n]/g, " ")}`);
  const omitted = s.omittedFindings ?? (s.variantCalls ?? 0) + (s.ambiguousCalls ?? 0) - (s.differences?.length ?? 0);
  if (omitted > 0) lines.push(`- ${omitted} additional findings; reopen the alignment for the complete list.`);
  if (s.reviewedReferenceLength !== undefined) lines.push(`- Reference length: ${s.reviewedReferenceLength} bp.`);
  if (s.reviewedReferenceSpans) {
    lines.push(`- Reviewed spans: ${s.reviewedReferenceSpans.map((span) => `${span.start}–${span.end}`).join(", ") || "none"}.`);
  }
  if (s.reviewedSources) {
    lines.push(`- Reviewed sources: ${s.reviewedSources.length}.`);
    for (const source of s.reviewedSources) lines.push(`  - ${JSON.stringify(source.path)} (${source.kind}; revision ${source.revision}).`);
  }
  return lines.join("\n");
}

export function readFlatMsaSnapshot(fm: Record<string, unknown>): MsaVerificationSnapshot | null {
  const raw = (name: string): unknown => fm[`${MSA_REVIEW_PREFIX}${name}`];
  const totalReads = asNumber(raw("total-reads"));
  const totalBp = asNumber(raw("total-bp"));
  const readsAboveQ20 = asNumber(raw("reads-above-q20"));
  const anchorTemplate = asString(raw("anchor-template"));
  const means = raw("mean-quality-per-read");
  if (totalReads == null || totalBp == null || readsAboveQ20 == null || !anchorTemplate || typeof means !== "string") return null;
  const meanQualityPerRead = totalReads ? means.split(",").map(value => value.trim() === "" ? -1 : Number(value)) : [];
  if (meanQualityPerRead.length !== totalReads || meanQualityPerRead.some((value) => !Number.isSafeInteger(value))) return null;
  const acceptedReads = asNumber(raw("accepted-reads")) ?? totalReads;
  const weakReads = asNumber(raw("weak-reads")) ?? 0;
  const unalignedReads = asNumber(raw("unaligned-reads")) ?? 0;
  const hiddenReads = asNumber(raw("hidden-reads")) ?? 0;
  const spans = raw("reviewed-reference-spans");
  const reviewedReferenceSpans = typeof spans === "string" ? spans.split(/,\s*/).filter(Boolean).map((span) => {
    const match = /^(\d+)\.\.(\d+)$/.exec(span);
    return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
  }) : undefined;
  if (reviewedReferenceSpans?.some((span) => !span || !Number.isSafeInteger(span.start)
    || !Number.isSafeInteger(span.end) || span.start < 1 || span.end < span.start)) return null;
  const reviewedSources = readFlatSources(fm, MSA_REVIEW_PREFIX);
  if (raw("reviewed-sources") != null && !reviewedSources) return null;
  const decisions = readFlatDecisions(fm);
  const spanMatch = /^(\d+)\.\.(\d+)$/.exec(asString(raw("reviewed-span")) ?? "");
  const reviewedSpan = spanMatch ? { start: Number(spanMatch[1]), end: Number(spanMatch[2]) } : undefined;
  return {
    ...(asString(raw("block-id")) ? { blockId: asString(raw("block-id")) } : {}),
    totalReads, totalBp, meanQualityPerRead, readsAboveQ20, anchorTemplate,
    acceptedReads, weakReads, unalignedReads, hiddenReads,
    ...(raw("status") === "verified" || raw("status") === "warning" || raw("status") === "unverified"
      ? { status: raw("status") as MolBioVerificationStatus } : {}),
    ...(asNumber(raw("differences")) !== undefined ? { variantCalls: asNumber(raw("differences")) } : {}),
    ...(asNumber(raw("ambiguous-calls")) !== undefined ? { ambiguousCalls: asNumber(raw("ambiguous-calls")) } : {}),
    ...(asNumber(raw("read-errors")) !== undefined ? { readErrors: asNumber(raw("read-errors")) } : {}),
    ...(asNumber(raw("accepted-differences")) !== undefined ? { acceptedDifferences: asNumber(raw("accepted-differences")) } : {}),
    ...(asNumber(raw("unresolved-differences")) !== undefined ? { unresolvedDifferences: asNumber(raw("unresolved-differences")) } : {}),
    ...(decisions ? { differenceDecisions: decisions } : {}),
    ...(reviewedSpan ? { reviewedSpan } : {}),
    ...(raw("reviewed-feature") ? { reviewedFeature: readReviewedFeature(raw("reviewed-feature")) } : {}),
    ...(asString(raw("reviewed-span-label")) !== undefined ? { reviewedSpanLabel: asString(raw("reviewed-span-label")) } : {}),
    ...(asNumber(raw("outside-span-differences")) !== undefined ? { outsideSpanDifferences: asNumber(raw("outside-span-differences")) } : {}),
    alignmentSummary: asString(raw("alignment-summary")) ?? `${acceptedReads} accepted, ${weakReads} weak, ${unalignedReads} unaligned`,
    ...(asNumber(raw("evidence-version")) !== undefined ? { evidenceVersion: asNumber(raw("evidence-version")) } : {}),
    ...(asString(raw("evidence-hash")) ? { evidenceHash: asString(raw("evidence-hash")) } : {}),
    ...(reviewedSources ? { reviewedSources } : {}),
    ...(asNumber(raw("reviewed-reference-length")) !== undefined
      ? { reviewedReferenceLength: asNumber(raw("reviewed-reference-length")) } : {}),
    ...(reviewedReferenceSpans ? { reviewedReferenceSpans: reviewedReferenceSpans as Array<{ start: number; end: number }> } : {}),
    ...(asString(raw("reference-fingerprint")) ? { reviewedReferenceFingerprint: asString(raw("reference-fingerprint")) } : {}),
  };
}

/**
 * Read the verification snapshot from an MSA note's frontmatter.
 * Tolerates the kebab-case canonical key plus camelCase / snake_case aliases.
 * Returns null when the key is missing or the value is not a record-like
 * object.
 */
export function readMsaSnapshotFromRecord(
  fm: Record<string, unknown>,
): MsaVerificationSnapshot | null {
  const flat = readFlatMsaSnapshot(fm);
  if (flat) return flat;
  for (const key of MSA_VERIFICATION_SNAPSHOT_KEYS) {
    const raw = fm[key];
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const totalReads = asNumber(rec["total-reads"] ?? rec["totalReads"] ?? rec["total_reads"]);
    const totalBp    = asNumber(rec["total-bp"]    ?? rec["totalBp"]    ?? rec["total_bp"]);
    const rawMeans   = rec["mean-quality-per-read"] ?? rec["meanQualityPerRead"] ?? rec["mean_quality_per_read"];
    const readsAboveQ20 = asNumber(rec["reads-above-q20"] ?? rec["readsAboveQ20"] ?? rec["reads_above_q20"]);
    const anchor = asString(rec["anchor-template"] ?? rec["anchorTemplate"] ?? rec["anchor_template"]);
    if (totalReads == null || totalBp == null || !Array.isArray(rawMeans)
        || readsAboveQ20 == null || anchor == null) {
      continue;
    }
    const meanQualityPerRead = rawMeans.map((v: unknown) => v == null || v === "" ? -1 : v)
      .filter((v: unknown): v is number => typeof v === "number" && Number.isFinite(v));
    const acceptedReads = asNumber(rec["accepted-reads"] ?? rec["acceptedReads"] ?? rec["accepted_reads"])
      ?? totalReads;
    const weakReads = asNumber(rec["weak-reads"] ?? rec["weakReads"] ?? rec["weak_reads"]) ?? 0;
    const unalignedReads = asNumber(rec["unaligned-reads"] ?? rec["unalignedReads"] ?? rec["unaligned_reads"]) ?? 0;
    const hiddenReads = asNumber(rec["hidden-reads"] ?? rec["hiddenReads"] ?? rec["hidden_reads"]) ?? 0;
    const alignmentSummary = asString(
      rec["alignment-summary"] ?? rec["alignmentSummary"] ?? rec["alignment_summary"],
    ) ?? `${acceptedReads} accepted, ${weakReads} weak, ${unalignedReads} unaligned`;
    const evidenceVersion = asNumber(
      rec["evidence-version"] ?? rec["evidenceVersion"] ?? rec["evidence_version"],
    );
    const evidenceHash = asString(
      rec["evidence-hash"] ?? rec["evidenceHash"] ?? rec["evidence_hash"],
    );
    const blockId = asString(rec["block-id"] ?? rec["blockId"] ?? rec["block_id"]);
    const rawStatus = rec["status"];
    const status = rawStatus === "verified" || rawStatus === "warning" || rawStatus === "unverified"
      ? rawStatus as MolBioVerificationStatus : undefined;
    const variantCalls = asNumber(rec["variant-calls"] ?? rec["variantCalls"] ?? rec["variant_calls"] ?? rec["differences"]);
    const ambiguousCalls = asNumber(rec["ambiguous-calls"] ?? rec["ambiguousCalls"] ?? rec["ambiguous_calls"]);
    const readErrors = asNumber(rec["read-errors"] ?? rec["readErrors"] ?? rec["read_errors"]);
    const acceptedDifferences = asNumber(rec["accepted-differences"] ?? rec["acceptedDifferences"] ?? rec["accepted_differences"]);
    const unresolvedDifferences = asNumber(rec["unresolved-differences"] ?? rec["unresolvedDifferences"] ?? rec["unresolved_differences"]);
    const outsideSpanDifferences = asNumber(rec["outside-span-differences"] ?? rec["outsideSpanDifferences"] ?? rec["outside_span_differences"]);
    const rawSpan = rec["reviewed-span"] ?? rec["reviewedSpan"] ?? rec["reviewed_span"];
    let reviewedSpan: SangerReviewedSpan | undefined;
    if (typeof rawSpan === "string") {
      const m = /^(\d+)\.\.(\d+)$/.exec(rawSpan.trim());
      if (m) reviewedSpan = { start: Number(m[1]), end: Number(m[2]) };
    } else if (rawSpan && typeof rawSpan === "object" && !Array.isArray(rawSpan)) {
      const { start, end } = rawSpan as Record<string, unknown>;
      if (typeof start === "number" && Number.isSafeInteger(start) && start >= 1
        && typeof end === "number" && Number.isSafeInteger(end) && end >= 1) {
        reviewedSpan = { start, end };
      }
    }
    const rawFeature = rec["reviewed-feature"] ?? rec["reviewedFeature"] ?? rec["reviewed_feature"];
    let reviewedFeature = readReviewedFeature(rawFeature);
    if (!reviewedFeature && rawFeature && typeof rawFeature === "object" && !Array.isArray(rawFeature)) {
      const f = rawFeature as Record<string, unknown>;
      if (asString(f.name) && Number.isSafeInteger(f.start) && Number.isSafeInteger(f.end)
        && (f.id === undefined || asString(f.id))
        && (f.strand === undefined || [-1, 0, 1].includes(f.strand as number))) {
        reviewedFeature = {
          ...(asString(f.id) ? { id: asString(f.id) } : {}),
          name: f.name as string,
          start: f.start as number,
          end: f.end as number,
          ...(f.strand !== undefined ? { strand: f.strand as -1 | 0 | 1 } : {}),
        };
      }
    }
    const reviewedSpanLabel = asString(rec["reviewed-span-label"] ?? rec["reviewedSpanLabel"] ?? rec["reviewed_span_label"]);
    const rawDecisions = rec["difference-decisions"] ?? rec["differenceDecisions"] ?? rec["difference_decisions"];
    const differenceDecisions = Array.isArray(rawDecisions)
      ? rawDecisions.flatMap((item): SangerDifferenceDecision[] => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const d = item as Record<string, unknown>;
        const key = asString(d.key);
        const decision = d.decision;
        const by = asString(d.by);
        const at = asIsoString(d.at);
        const reason = asString(d.reason)?.trim() || undefined;
        if (!key || (decision !== "accepted" && decision !== "rejected" && decision !== "read-error") || !by || !at) return [];
        return [{ key, decision, by, at, ...(reason ? { reason } : {}) }];
      })
      : undefined;
    const reviewedReferenceFingerprint = asString(
      rec["reference-fingerprint"] ?? rec["reviewedReferenceFingerprint"]
      ?? rec["reviewed-reference-fingerprint"] ?? rec["reviewed_reference_fingerprint"],
    );
    const reviewedSources = readReviewedSources(
      rec["reviewed-sources"] ?? rec["reviewedSources"] ?? rec["reviewed_sources"],
    );
    const reviewedReferenceLength = asNumber(
      rec["reviewed-reference-length"] ?? rec["reviewedReferenceLength"] ?? rec["reviewed_reference_length"],
    );
    const rawReferenceSpans = rec["reviewed-reference-spans"] ?? rec["reviewedReferenceSpans"] ?? rec["reviewed_reference_spans"];
    return {
      ...(blockId ? { blockId } : {}),
      totalReads,
      totalBp,
      meanQualityPerRead,
      readsAboveQ20,
      anchorTemplate: anchor,
      acceptedReads,
      weakReads,
      unalignedReads,
      hiddenReads,
      alignmentSummary,
      ...(status ? { status } : {}),
      ...(variantCalls !== undefined ? { variantCalls } : {}),
      ...(ambiguousCalls !== undefined ? { ambiguousCalls } : {}),
      ...(readErrors !== undefined ? { readErrors } : {}),
      ...(acceptedDifferences !== undefined ? { acceptedDifferences } : {}),
      ...(unresolvedDifferences !== undefined ? { unresolvedDifferences } : {}),
      ...(outsideSpanDifferences !== undefined ? { outsideSpanDifferences } : {}),
      ...(reviewedSpan ? { reviewedSpan } : {}),
      ...(reviewedFeature ? { reviewedFeature } : {}),
      ...(reviewedSpanLabel ? { reviewedSpanLabel } : {}),
      ...(differenceDecisions?.length ? { differenceDecisions } : {}),
      ...(evidenceVersion !== undefined ? { evidenceVersion } : {}),
      ...(evidenceHash ? { evidenceHash } : {}),
      ...(reviewedSources ? { reviewedSources } : {}),
      ...(reviewedReferenceLength !== undefined ? { reviewedReferenceLength } : {}),
      ...(Array.isArray(rawReferenceSpans)
        ? { reviewedReferenceSpans: (rawReferenceSpans as unknown[]).flatMap((span) => {
          if (!span || typeof span !== "object") return [];
          const { start, end } = span as Record<string, unknown>;
          return typeof start === "number" && Number.isSafeInteger(start) && start > 0
            && typeof end === "number" && Number.isSafeInteger(end) && end >= start
            ? [{ start, end }] : [];
        }) } : {}),
      ...(reviewedReferenceFingerprint ? { reviewedReferenceFingerprint } : {}),
    };
  }
  return null;
}

/**
 * Read the verification snapshot from an MSA note's frontmatter.
 * Tolerates the kebab-case canonical key plus camelCase / snake_case aliases.
 * Returns null when the key is missing or the value is not a record-like
 * object.
 */
export function readMsaVerificationSnapshot(
  app: App,
  file: TFile, blockId?: string, multiple = false,
): MsaVerificationSnapshot | null {
  const fields = app.metadataCache.getFileCache(file)?.frontmatter;
  const fm = fields && (blockId || multiple ? msaReviewForBlock(fields, blockId, multiple) : fields);
  return fm ? readMsaSnapshotFromRecord(fm) : null;
}

/**
 * Set the initial `built_against` link when the MSA Builder knows the anchor.
 * Preserve any existing link so an explicit re-anchor or manual edit wins.
 * Only Mark Verified writes the timestamp and the plasmid's reverse link.
 */
export async function writeMsaBuiltAgainstAtConstruction(
  app: App,
  msaFile: TFile,
  plasmidPath: string,
  opts?: { expectedMtime?: number },
): Promise<void> {
  const trimmed = plasmidPath.trim();
  if (!trimmed) {
    throw new Error("writeMsaBuiltAgainstAtConstruction: plasmidPath is empty");
  }
  await safeProcessFrontMatter(app, msaFile, (fm) => {
    // Defensive: don't overwrite a value already present under ANY alias —
    // a re-anchor flow may have set built_against (or the camelCase /
    // namespaced spelling) before this construction-time writer runs.
    for (const key of BUILT_AGAINST_KEYS) {
      const existing = fm[key];
      if (typeof existing === "string" && existing.trim().length > 0) {
        return;
      }
    }
    fm[CANONICAL_BUILT_AGAINST_KEY] = trimmed;
  }, opts?.expectedMtime != null ? { expectedMtime: opts.expectedMtime } : undefined);
}

/**
 * Remove an MSA note path from a plasmid note's `verifications:`
 * frontmatter list. Used by the "Unmark verified" path so users can correct
 * a wrong anchor without hand-editing frontmatter. No-op if the path isn't
 * present (write still happens to normalize the key to canonical form).
 *
 * Also walks the alias key (`molbio-verifications`) so legacy entries are
 * scrubbed alongside canonical ones.
 */
export async function removeReverseVerificationLink(
  app: App,
  plasmidFile: TFile,
  msaPath: string,
  opts?: Pick<SafeProcessOptions, "expectedMtime" | "expectedRevision" | "assertCurrent">,
): Promise<void> {
  const trimmed = msaPath.trim();
  if (!trimmed) return;
  await safeProcessFrontMatter(app, plasmidFile, (fm) => {
    removeReverseVerificationFromFrontmatter(app, plasmidFile.path, fm, trimmed);
  }, opts);
}

function removeReverseVerificationFromFrontmatter(app: App, fromPath: string, fm: Record<string, unknown>, trimmed: string): void {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const key of VERIFICATIONS_KEYS) {
    for (const path of verificationListEntries(app, fromPath, fm[key])) {
      const target = verificationTarget(app, path, fromPath);
      if (target === trimmed) continue;
      if (seen.has(target)) continue;
      seen.add(target);
      next.push(path);
    }
    // Drop legacy alias key — we always emit the canonical key below.
    if (key !== CANONICAL_VERIFICATIONS_KEY) delete fm[key];
  }
  if (next.length === 0) {
    delete fm[CANONICAL_VERIFICATIONS_KEY];
  } else {
    fm[CANONICAL_VERIFICATIONS_KEY] = next;
  }
}
