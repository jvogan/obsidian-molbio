import type { App, TFile } from "obsidian";
import {
  alignmentConfidence,
  computeSavedSangerReviewEvidenceHash,
  computeSangerReviewedReferenceFingerprint,
  computeSangerVerificationEvidenceHash,
  SANGER_MSA_REVIEW_EVIDENCE_VERSION,
  type SangerMSADocument,
} from "../../plasmid/sanger-msa";
import { sangerPlacementLabel } from "../../plasmid/sanger-alignment-policy";
import type { SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import { sangerCoveragePercent, sangerScopedVerdict, type SangerDifferenceDecision, type SangerReviewedSpan, type SangerReviewedFeature } from "../../plasmid/identity";
import {
  computeMsaVerificationSnapshot,
  isVerifiedSiblingRecord,
  msaRecordReference,
  msaReviewForBlock,
  msaReviewSectionHandEdited,
  msaReviewState,
  readMsaVerificationSnapshot, msaReviewRecords, readFlatMsaSnapshot, readVerificationsList,
  serializeMsaBlockReviewRecord,
  writeMsaBuiltAgainst,
  writeReverseVerificationLink,
  removeReverseVerificationLink,
} from "../../vault-metadata";
import { loadSangerReviewEvidenceHashes, sangerReferenceFingerprints, sangerReviewBlocks, sangerReviewedReferenceAnnotations } from "./sanger-msa-document";
import { SafeProcessConflictError } from "../../util/frontmatter-safe";
import { AtomicVaultTextConflictError, parseSourceFrontmatter } from "../../util/source-frontmatter";
import { computeVaultBinaryRevision, computeVaultRevision } from "../../vault-revision";
import { maskFencedCode as sharedMaskFencedCode } from "../../../addons/gbrain/src/genbank-archive-privacy.mjs";
import { notify } from "../../util/notify";
import { isSangerVerificationEvidenceFresh, assessSangerVerification, defaultSangerReviewSpan, sangerReviewSpanChoices, sangerVerdictHeadline, type SangerVerificationGate } from "./sanger-verification";

/**
 * The toast after a save. A span verdict names its span (a percentage of the
 * span would read as the reference's); a whole-reference verdict gives its Q20
 * coverage as the header and the review do: 330 of 815 bp is 40.4%.
 */
export function sangerSavedReviewNotice(gate: SangerVerificationGate): string {
  if (gate.status !== "verified") return `Saved review: ${sangerVerdictHeadline(gate).text}.`;
  const verdict = gate.status[0].toUpperCase() + gate.status.slice(1);
  return `Saved review: ${gate.reviewedSpan ? sangerScopedVerdict(verdict, gate.reviewedSpan, gate.templateLength)
    : `${verdict}, ${sangerCoveragePercent(gate.templateCoverage)} at Q20+`}.`;
}
import { reviewSangerVerificationEvidence } from "./sanger-verification-review-modal";
import {
  assertSangerSourceRevisions,
  assertSangerSourceRevisionStats,
  SangerVerificationSourcesChangedError,
} from "./sanger-source-revisions";

interface MarkVerifiedClickArgs {
  app: App;
  msaTFile: TFile | null;
  msaSourcePath: string | undefined;
  plasmidTFile: TFile | null;
  plasmidPath: string | undefined;
  btn: HTMLButtonElement;
  doc: SangerMSADocument;
  setHint: (el: HTMLElement, text: string) => void;
  onSourcesChanged?: () => void;
  onSaved?: () => void;
}

const maskFencedCode: (source: string) => string = sharedMaskFencedCode;

const REVIEW_MANAGED_FM_KEYS = new Set([
  "built_against", "builtAgainst", "molbio-built-against",
  "verifications", "molbio-verifications",
  "molbio-msa-reviewed-at", "molbio-msa-verified-at",
  "molbio-msa-verification-snapshot", "molbioMsaVerificationSnapshot", "molbio_msa_verification_snapshot",
]);

function isReviewManagedFmKey(key: string): boolean {
  return REVIEW_MANAGED_FM_KEYS.has(key) || key.startsWith("molbio-msa-review-");
}

function stripFrontmatter(source: string): string {
  return source.replace(/^\uFEFF?---[ \t]*\r?\n(?:---|[\s\S]*?\r?\n---)[ \t]*(?:\r?\n|$)/, "");
}

function stripFrontmatterAndMsaReview(source: string): string {
  const withoutFm = stripFrontmatter(source);
  const start = "<!-- molbio:msa-review:start -->";
  const end = "<!-- molbio:msa-review:end -->";
  const masked = maskFencedCode(withoutFm);
  const startAt = masked.lastIndexOf(start);
  const endAt = startAt < 0 ? -1 : masked.indexOf(end, startAt + start.length);
  const body = endAt >= 0
    ? withoutFm.slice(0, startAt) + withoutFm.slice(endAt + end.length)
    : withoutFm;
  return body.replace(/\r\n/g, "\n").trimEnd();
}

function filteredFrontmatterSignature(source: string, ignoreKey: (key: string) => boolean): string | null {
  const parsed = parseSourceFrontmatter(source);
  if (parsed.present && !parsed.frontmatter) return null;
  const entries = Object.entries(parsed.frontmatter ?? {})
    .filter(([key]) => !ignoreKey(key))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function isVerificationsOnlyReferenceChange(beforeRef: string, afterRef: string): boolean {
  if (stripFrontmatter(beforeRef) !== stripFrontmatter(afterRef)) return false;
  const ignore = (key: string) => key === "verifications" || key === "molbio-verifications";
  const sigBefore = filteredFrontmatterSignature(beforeRef, ignore);
  const sigAfter = filteredFrontmatterSignature(afterRef, ignore);
  return sigBefore !== null && sigBefore === sigAfter;
}

function isConcurrentSiblingReviewOnlyHostChange(
  beforeHost: string,
  afterHost: string,
  ownBlockId: string | undefined,
  ownBlockBody: string | undefined,
  multipleBlocks: boolean,
  app?: App,
  msaPath?: string,
): boolean {
  if (!multipleBlocks || !ownBlockId || ownBlockBody === undefined) return false;
  const afterBlocks = new Map(
    sangerReviewBlocks(afterHost)
      .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
      .map(block => [block.blockId, block.body]),
  );
  if (afterBlocks.get(ownBlockId) !== ownBlockBody) return false;
  if (stripFrontmatterAndMsaReview(beforeHost) !== stripFrontmatterAndMsaReview(afterHost)) return false;
  const sigBefore = filteredFrontmatterSignature(beforeHost, isReviewManagedFmKey);
  const sigAfter = filteredFrontmatterSignature(afterHost, isReviewManagedFmKey);
  if (sigBefore === null || sigBefore !== sigAfter) return false;
  const beforeFm = parseSourceFrontmatter(beforeHost).frontmatter;
  const afterFm = parseSourceFrontmatter(afterHost).frontmatter;
  if (!afterFm) return false;
  const topId = afterFm["molbio-msa-review-block-id"];
  if (typeof topId !== "string" || topId.length === 0 || topId === ownBlockId) return false;
  // Reject whenever this block's own saved review changed, even if a subsequent
  // sibling save moved that newer review into a sibling slot.
  const beforeOwnSig = serializeMsaBlockReviewRecord(beforeFm, ownBlockId, multipleBlocks, app, msaPath);
  const afterOwnSig = serializeMsaBlockReviewRecord(afterFm, ownBlockId, multipleBlocks, app, msaPath);
  // The write replaces the whole generated section, so text a person put there
  // meanwhile would be lost.
  return beforeOwnSig === afterOwnSig && !msaReviewSectionHandEdited(afterHost, beforeHost, ownBlockId);
}

class AlignmentReviewChangedError extends Error {
  constructor() {
    super("The alignment changed. Review the current alignment before saving.");
    this.name = "AlignmentReviewChangedError";
  }
}

/** The button and tests use this same review-and-write handler. */
export async function handleMarkVerifiedClick(args: MarkVerifiedClickArgs): Promise<void> {
  const { app, msaTFile, msaSourcePath, plasmidTFile, plasmidPath, btn, doc, setHint } = args;
  if (btn.disabled || btn.getAttribute("aria-busy") === "true") return;
  if (!plasmidPath || !plasmidTFile) {
    notify.warn("Choose a vault reference in Reference & reads before saving verification.");
    return;
  }
  if (!msaTFile || !msaSourcePath) {
    notify.warn("Save this alignment in a vault note before saving verification.");
    return;
  }
  // Earlier decisions and span carry over, so an accepted mutation is not asked
  // about twice. Without an earlier choice the span is the insert, if annotated.
  if (!doc.multipleBlocks && doc.sourceRevision?.reviewBlockId) {
    doc.multipleBlocks = true;
    doc.blockId = doc.sourceRevision.reviewBlockId;
  }
  const saved = readMsaVerificationSnapshot(app, msaTFile, doc.blockId, doc.multipleBlocks);
  const previous = isSangerVerificationEvidenceFresh(saved, doc) ? saved : null;
  let decisions: SangerDifferenceDecision[] = previous?.differenceDecisions ?? [];
  let reviewedSpan: SangerReviewedSpan | null = previous?.status ? previous.reviewedSpan ?? null : defaultSangerReviewSpan(doc);
  let feature: SangerReviewedFeature | null | undefined = previous ? previous.reviewedFeature ?? null : undefined;
  const assess = (next: readonly SangerDifferenceDecision[], span = reviewedSpan, target = feature) =>
    assessSangerVerification(doc, { decisions: next, reviewedSpan: span, reviewedFeature: target });
  let gate = assess(decisions);
  if (!gate.allowed) {
    notify.warn(`Not enough measured Q20 calls; ${gate.summary}. ${gate.warningReasons.join(". ")} Check the traces.`);
    return;
  }
  const hostRevision = doc.sourceRevision;
  const referenceRevision = doc.template.sourceRevision;
  if (
    hostRevision?.path !== msaSourcePath
    || referenceRevision?.path !== plasmidPath
    || doc.reads.some((read) => read.sourcePath && read.sourceRevision?.path !== read.sourcePath)
  ) {
    notify.warn("Reload the saved alignment to review its current source files before verification.");
    args.onSourcesChanged?.();
    return;
  }
  const reviewedSources: SangerSourceRevision[] = [hostRevision, referenceRevision];
  for (const read of doc.reads) if (read.sourceRevision) reviewedSources.push(read.sourceRevision);
  const reviewedHash = computeSangerVerificationEvidenceHash(doc);
  const choices = sangerReviewSpanChoices(doc);
  const featureContext = JSON.stringify(choices);
  const snapshot = computeMsaVerificationSnapshot(
    doc.reads.map((read) => ({
      quality: read.quality,
      sequence: read.sequence,
      confidence: alignmentConfidence(read.alignment),
      hidden: read.viewState.hidden,
    })),
    doc.template.name,
    { version: SANGER_MSA_REVIEW_EVIDENCE_VERSION, hash: reviewedHash },
  );
  snapshot.blockId = doc.blockId;
  const recordVerdict = (): void => {
    snapshot.reviewedFeature = gate.reviewedFeature;
    snapshot.reviewedSources = [{ ...hostRevision }, { ...referenceRevision }];
    for (const read of doc.reads) {
      if (read.sourceRevision) snapshot.reviewedSources.push({
        ...read.sourceRevision, participation: gate.participation.get(read),
        placementLabel: read.alignment.placement?.status === "ambiguous"
          ? sangerPlacementLabel(read.alignment.placement, read.alignment.circularReferenceLength) : undefined,
        alignedIdentity: read.alignment.pairwiseIdentity * 100,
        coverage: gate.readCoverage.get(read) ?? 0,
      });
    }
    snapshot.status = gate.status;
    snapshot.acceptedReads = gate.accepted;
    snapshot.variantCalls = gate.variantCalls;
    snapshot.ambiguousCalls = gate.ambiguousCalls;
    snapshot.differences = gate.differences;
    snapshot.omittedFindings = gate.omittedFindings;
    snapshot.outsideSpanDifferences = gate.outsideSpanDifferences;
    snapshot.reviewedSpanLabel = gate.reviewedSpanLabel;
    snapshot.acceptedDifferences = gate.acceptedDifferences;
    snapshot.readErrors = gate.readErrors;
    snapshot.unresolvedDifferences = gate.unresolvedDifferences;
    snapshot.differenceDecisions = gate.decisions.map((decision) => ({ ...decision }));
    if (gate.reviewedSpan) snapshot.reviewedSpan = { ...gate.reviewedSpan };
    else delete snapshot.reviewedSpan;
    snapshot.alignmentSummary = `${gate.summary}; ${gate.status}; ${gate.scopeSummary}; ${gate.warningReasons.join("; ")}`;
    snapshot.reviewedReferenceLength = gate.templateLength;
    snapshot.reviewedReferenceSpans = gate.coveredReferenceSpans.map((span) => ({ ...span }));
    snapshot.evidenceHash = computeSangerVerificationEvidenceHash(doc, snapshot);
  };
  snapshot.reviewedReferenceFingerprint = computeSangerReviewedReferenceFingerprint(doc.template);

  const nonRefNonHostSources = reviewedSources.filter((source) =>
    source.path !== msaSourcePath
    && !(source.kind === "text" && snapshot.reviewedReferenceFingerprint && source.path === plasmidPath),
  );
  let writing = false;
  const assertCurrent = (strictReference = !writing): void => {
    if (
      (!writing && !btn.isConnected)
      || doc.blockId !== snapshot.blockId
      || JSON.stringify(sangerReviewSpanChoices(doc)) !== featureContext
      || computeSangerVerificationEvidenceHash(doc) !== reviewedHash
    ) throw new AlignmentReviewChangedError();
    if (msaTFile.path !== msaSourcePath || app.vault.getAbstractFileByPath(msaSourcePath) !== msaTFile) {
      throw new SangerVerificationSourcesChangedError(msaSourcePath);
    }
    if (plasmidTFile.path !== plasmidPath || app.vault.getAbstractFileByPath(plasmidPath) !== plasmidTFile) {
      throw new SangerVerificationSourcesChangedError(plasmidPath);
    }
    // These files are not changed by our forward-link write. Check them again
    // inside each target transaction, after any queueing in vault.process.
    assertSangerSourceRevisionStats(
      app,
      strictReference ? reviewedSources.filter((source) => source.path !== msaSourcePath) : nonRefNonHostSources,
    );
  };
  const label = btn.querySelector<HTMLElement>(".molbio-smsa-header-btn-label");
  const previousLabel = label?.textContent ?? "Save review";
  btn.disabled = true;
  btn.classList.add("is-writing");
  btn.setAttribute("aria-busy", "true");
  if (label) label.textContent = "Reviewing…";
  let complete = false;
  let needsReload = false;
  try {
    await assertSangerSourceRevisions(app, reviewedSources);
    assertCurrent(true);
    const hostTextAtStart = await app.vault.read(msaTFile);
    if (computeVaultRevision(hostTextAtStart) !== hostRevision.revision) {
      throw new SangerVerificationSourcesChangedError(msaSourcePath);
    }
    const startBlocksById = new Map(
      sangerReviewBlocks(hostTextAtStart)
        .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
        .map(block => [block.blockId, block.body]),
    );
    const startBlockBody = doc.blockId ? startBlocksById.get(doc.blockId) : undefined;
    const startFm = parseSourceFrontmatter(hostTextAtStart).frontmatter;
    const startMultipleBlocks = doc.multipleBlocks || startBlocksById.size > 1 || msaReviewRecords(startFm ?? {}).length > 1;
    const startOwnBlockRecordSignature = doc.blockId
      ? serializeMsaBlockReviewRecord(startFm, doc.blockId, startMultipleBlocks, app, msaSourcePath)
      : undefined;
    const refTextAtStart = plasmidPath !== msaSourcePath && plasmidTFile.extension.toLowerCase() === "md"
      ? await app.vault.read(plasmidTFile)
      : null;
    if (refTextAtStart !== null && computeVaultRevision(refTextAtStart) !== referenceRevision.revision) {
      throw new SangerVerificationSourcesChangedError(plasmidPath);
    }
    if ((reviewedSpan !== null || gate.requiresConfirmation || previous?.status === "verified") && !await reviewSangerVerificationEvidence(app, gate, {
      reassess: assess,
      onDecisions: (next, span, target) => {
        if (span !== undefined) feature = target ?? null;
        decisions = next;
        if (span !== undefined) reviewedSpan = span;
      },
      spanChoices: choices,
      topology: doc.template.topology,
      differenceSites: assessSangerVerification(doc, { decisions, includeProtein: true }).differenceSites,
    })) return;
    gate = assess(decisions);
    if (!gate.allowed) return;
    recordVerdict();
    const reviewedDocForCheck: SangerMSADocument = { ...doc, reviewSnapshot: snapshot };
    const preWriteMultiple = doc.multipleBlocks || startBlocksById.size > 1;
    await assertSangerSourceRevisions(app, nonRefNonHostSources);
    let activeHostMtime = hostRevision.mtime;
    let activeHostRevision = hostRevision.revision;
    if (
      msaTFile.stat.mtime !== hostRevision.mtime
      || msaTFile.stat.size !== hostRevision.size
      || computeVaultRevision(await app.vault.read(msaTFile)) !== hostRevision.revision
    ) {
      const latestHost = await app.vault.read(msaTFile);
      if (!isConcurrentSiblingReviewOnlyHostChange(hostTextAtStart, latestHost, doc.blockId, startBlockBody, preWriteMultiple, app, msaSourcePath)) {
        throw new SangerVerificationSourcesChangedError(msaSourcePath);
      }
      activeHostMtime = msaTFile.stat.mtime;
      activeHostRevision = computeVaultRevision(latestHost);
    }
    let refChangedOnlyVerifications = false;
    if (plasmidPath !== msaSourcePath && referenceRevision.kind === "text" && snapshot.reviewedReferenceFingerprint) {
      const latestRef = await app.vault.read(plasmidTFile);
      const latestRefRev = computeVaultRevision(latestRef);
      if (
        plasmidTFile.stat.mtime !== referenceRevision.mtime
        || plasmidTFile.stat.size !== referenceRevision.size
        || latestRefRev !== referenceRevision.revision
      ) {
        if (
          refTextAtStart === null
          || !isVerificationsOnlyReferenceChange(refTextAtStart, latestRef)
          || !sangerReferenceFingerprints(latestRef, plasmidPath, reviewedDocForCheck).has(snapshot.reviewedReferenceFingerprint)
        ) {
          throw new SangerVerificationSourcesChangedError(plasmidPath);
        }
        refChangedOnlyVerifications = true;
      }
    }
    assertCurrent(!refChangedOnlyVerifications);
    if (label) label.textContent = "Saving…";
    writing = true;
    const getVaultFile = (path: string): TFile | null => {
      const file = (app.vault as typeof app.vault & { getFileByPath?: (p: string) => TFile | null }).getFileByPath?.(path)
        ?? app.vault.getAbstractFileByPath(path);
      return file && "extension" in file ? file as TFile : null;
    };
    const isBinaryRefFor = (snap: ReturnType<typeof readFlatMsaSnapshot>, refPath: string): boolean =>
      Boolean(snap?.reviewedSources?.some(source =>
        source.kind === "binary" && !source.participation && source.path === refPath));
    const checkSiblingSources = async (sources: readonly SangerSourceRevision[]): Promise<"ok" | "stale" | "unsettled"> => {
      for (const source of sources) {
        let settled = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const file = getVaultFile(source.path);
          if (!file || file.path !== source.path || file.stat.mtime !== source.mtime || file.stat.size !== source.size) {
            return "stale";
          }
          const beforeMtime = file.stat.mtime;
          const beforeSize = file.stat.size;
          let content: string | ArrayBuffer;
          try {
            content = source.kind === "binary" ? await app.vault.readBinary(file) : await app.vault.read(file);
          } catch {
            return "unsettled";
          }
          if (file.path !== source.path || app.vault.getAbstractFileByPath(source.path) !== file) {
            return "stale";
          }
          if (file.stat.mtime !== beforeMtime || file.stat.size !== beforeSize) continue;
          const rev = typeof content === "string" ? computeVaultRevision(content) : computeVaultBinaryRevision(content);
          if (rev !== source.revision) return "stale";
          settled = true;
          break;
        }
        if (!settled) return "unsettled";
      }
      return "ok";
    };

    const verifiedSiblingBlockIds = new Set<string>();
    const verifiedSiblingSameRefIds = new Set<string>();
    const siblingMetaById = new Map<string, {
      ref: string;
      binaryRef: boolean;
      refFingerprint?: string;
      refTextRev?: string;
      hasFeatureScope: boolean;
      evidenceHash?: string;
      sources: SangerSourceRevision[];
      blockBody?: string;
    }>();
    const verifyCandidateSiblings = async (
      candidates: ReadonlyArray<{ id: string; ref: string; record: Record<string, unknown> }>,
      currentFm: Record<string, unknown>,
      liveBlocks: ReadonlyMap<string, string>,
    ): Promise<{ staleRefs: Set<string>; settled: boolean }> => {
      const staleRefs = new Set<string>();
      if (candidates.length === 0) return { staleRefs, settled: true };
      const liveMap = new Map<string, Record<string, unknown>>([[msaSourcePath, currentFm]]);
      const refFileOf = (ref: string) =>
        ref === plasmidPath ? plasmidTFile : ref === msaSourcePath ? msaTFile : getVaultFile(ref);

      for (let attempt = 0; attempt < 3; attempt++) {
        const hostMtimeBefore = msaTFile.stat.mtime;
        const hostSizeBefore = msaTFile.stat.size;
        const textSnapshots = new Map<string, {
          file: TFile; mtime: number; size: number; rev: string; fps: ReadonlySet<string>;
        }>();
        const binaryStats = new Map<string, { file: TFile; mtime: number; size: number }>();
        let readFailed = false;
        for (const { ref, record } of candidates) {
          const refFile = refFileOf(ref);
          if (!refFile) continue;
          const snap = readFlatMsaSnapshot(record);
          if (isBinaryRefFor(snap, ref)) {
            if (!binaryStats.has(ref)) {
              binaryStats.set(ref, { file: refFile, mtime: refFile.stat.mtime, size: refFile.stat.size });
            }
          } else if (!textSnapshots.has(ref)) {
            const mtime = refFile.stat.mtime;
            const size = refFile.stat.size;
            let text: string;
            try {
              text = await app.vault.read(refFile);
            } catch {
              readFailed = true;
              break;
            }
            textSnapshots.set(ref, {
              file: refFile,
              mtime,
              size,
              rev: computeVaultRevision(text),
              fps: sangerReferenceFingerprints(text, ref),
            });
          }
        }
        if (readFailed) continue;
        const hashes = await loadSangerReviewEvidenceHashes(app, [msaSourcePath], undefined, liveMap);
        let shifted = Boolean(hashes.unsettledPaths?.has(msaSourcePath))
          || msaTFile.stat.mtime !== hostMtimeBefore
          || msaTFile.stat.size !== hostSizeBefore
          || app.vault.getAbstractFileByPath(msaSourcePath) !== msaTFile;
        if (!shifted) {
          for (const entry of binaryStats.values()) {
            if (entry.file.stat.mtime !== entry.mtime || entry.file.stat.size !== entry.size) {
              shifted = true;
              break;
            }
          }
        }
        if (!shifted) {
          for (const entry of textSnapshots.values()) {
            let reRead: string;
            try {
              reRead = await app.vault.read(entry.file);
            } catch {
              shifted = true;
              break;
            }
            if (entry.file.stat.mtime !== entry.mtime || entry.file.stat.size !== entry.size
              || computeVaultRevision(reRead) !== entry.rev) {
              shifted = true;
              break;
            }
          }
        }
        if (shifted) continue;

        for (const { id, ref, record } of candidates) {
          const snap = readFlatMsaSnapshot(record);
          const binaryRef = isBinaryRefFor(snap, ref);
          const textEntry = binaryRef ? undefined : textSnapshots.get(ref);
          if (!binaryRef && !textEntry) {
            if (ref !== msaSourcePath && ref !== plasmidPath) staleRefs.add(ref);
            continue;
          }
          const fps = binaryRef
            ? new Set(snap?.reviewedReferenceFingerprint ? [snap.reviewedReferenceFingerprint] : [])
            : textEntry!.fps;
          if (msaReviewState(app, msaSourcePath, ref, liveMap, () => fps, hashes, id) === "verified") {
            verifiedSiblingBlockIds.add(id);
            if (ref === plasmidPath) verifiedSiblingSameRefIds.add(id);
            const sources = (snap?.reviewedSources ?? []).filter(source =>
              source.path !== msaSourcePath
              && !(source.kind === "text" && snap?.reviewedReferenceFingerprint && source.path === ref),
            );
            siblingMetaById.set(id, {
              ref,
              binaryRef,
              refFingerprint: snap?.reviewedReferenceFingerprint,
              refTextRev: textEntry?.rev,
              hasFeatureScope: Boolean(snap?.reviewedFeature || snap?.reviewedSpanLabel),
              evidenceHash: snap?.evidenceHash,
              sources,
              blockBody: liveBlocks.get(id),
            });
          } else if (ref !== msaSourcePath && ref !== plasmidPath) {
            staleRefs.add(ref);
          }
        }
        return { staleRefs, settled: true };
      }
      return { staleRefs, settled: false };
    };
    const initialHostText = await app.vault.read(msaTFile);
    const diskFrontmatter = parseSourceFrontmatter(initialHostText).frontmatter ?? {};
    const existingRecords = msaReviewRecords(diskFrontmatter);
    const hasMultipleBlocks = doc.multipleBlocks || startBlocksById.size > 1 || existingRecords.length > 1;
    const initialBlocksById = new Map(
      sangerReviewBlocks(initialHostText)
        .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
        .map(block => [block.blockId, block.body]),
    );
    const currentBlockBody = doc.blockId ? initialBlocksById.get(doc.blockId) : undefined;
    const priorVerifiedCrossRefs = new Set<string>();
    for (const record of existingRecords) {
      const recId = record["molbio-msa-review-block-id"];
      const isCurrentRec = doc.blockId ? recId === doc.blockId : !hasMultipleBlocks;
      if (!isCurrentRec) continue;
      const oldRef = msaRecordReference(app, msaSourcePath, record);
      if (oldRef && oldRef !== msaSourcePath && oldRef !== plasmidPath) {
        priorVerifiedCrossRefs.add(oldRef);
      }
    }
    if (hasMultipleBlocks) {
      const siblingRecords = existingRecords
        .filter(record => record["molbio-msa-review-block-id"] !== doc.blockId);
      for (const record of siblingRecords) {
        const ref = msaRecordReference(app, msaSourcePath, record);
        if (ref && ref !== msaSourcePath && ref !== plasmidPath && readFlatMsaSnapshot(record)?.status === "verified") {
          priorVerifiedCrossRefs.add(ref);
        }
      }
      const candidates = siblingRecords.flatMap(record => {
        const ref = msaRecordReference(app, msaSourcePath, record);
        const id = String(record["molbio-msa-review-block-id"] ?? "");
        if (!ref || !id || !isVerifiedSiblingRecord(app, msaSourcePath, ref, record)) return [];
        return [{ id, ref, record }];
      });
      if (candidates.length > 0) {
        let initialSettled = true;
        try {
          initialSettled = (await verifyCandidateSiblings(candidates, diskFrontmatter, initialBlocksById)).settled;
        } catch {
          initialSettled = false;
        }
        if (!initialSettled) {
          throw new SafeProcessConflictError(msaTFile, activeHostMtime, msaTFile.stat.mtime);
        }
      }
      assertCurrent(false);
    }
    const hasLiveVerifiedReviewOnDiskFor = async (
      refPath: string,
      preReadHost?: string,
    ): Promise<"verified" | "unverified" | "unsettled"> => {
      try {
        const hostMtimeBefore = msaTFile.stat.mtime;
        const hostSizeBefore = msaTFile.stat.size;
        const currentHost = preReadHost ?? await app.vault.read(msaTFile);
        const currentFm = parseSourceFrontmatter(currentHost).frontmatter ?? {};
        const liveMap = new Map<string, Record<string, unknown>>([[msaSourcePath, currentFm]]);
        const refFile = refPath === plasmidPath ? plasmidTFile : refPath === msaSourcePath ? msaTFile : getVaultFile(refPath);
        if (!refFile) return "unverified";
        const liveBlocks = new Set(
          sangerReviewBlocks(currentHost)
            .map(block => block.blockId)
            .filter((id): id is string => Boolean(id)),
        );
        const matching = msaReviewRecords(currentFm).filter(rec => {
          const id = String(rec["molbio-msa-review-block-id"] ?? "");
          return Boolean(id && isVerifiedSiblingRecord(app, msaSourcePath, refPath, rec, liveBlocks));
        });
        if (matching.length === 0) return "unverified";
        const hashes = await loadSangerReviewEvidenceHashes(app, [msaSourcePath], undefined, liveMap);
        if (hashes.unsettledPaths?.has(msaSourcePath)
          || (!preReadHost && (msaTFile.stat.mtime !== hostMtimeBefore || msaTFile.stat.size !== hostSizeBefore))) {
          return "unsettled";
        }
        let textFps: ReadonlySet<string> | null = null;
        for (const rec of matching) {
          const id = String(rec["molbio-msa-review-block-id"] ?? "");
          const snap = readFlatMsaSnapshot(rec);
          const binaryRef = isBinaryRefFor(snap, refPath);
          const fps = binaryRef
            ? new Set(snap?.reviewedReferenceFingerprint ? [snap.reviewedReferenceFingerprint] : [])
            : (textFps ??= sangerReferenceFingerprints(await app.vault.read(refFile), refPath));
          if (msaReviewState(app, msaSourcePath, refPath, liveMap, () => fps, hashes, id) === "verified") {
            return "verified";
          }
        }
        return "unverified";
      } catch {
        return "unsettled";
      }
    };
    const removeReverseLinkIfUnverified = async (targetRefPath: string, targetFile: TFile): Promise<void> => {
      if (targetRefPath === msaSourcePath || targetFile.extension.toLowerCase() !== "md") return;
      for (let attempt = 0; attempt < 3; attempt++) {
        const hostMtime = msaTFile.stat.mtime;
        const hostSize = msaTFile.stat.size;
        let hostTextBefore: string;
        let targetTextBefore: string;
        try {
          hostTextBefore = await app.vault.read(msaTFile);
          targetTextBefore = await app.vault.read(targetFile);
        } catch {
          continue;
        }
        const hostRevBefore = computeVaultRevision(hostTextBefore);
        const targetMtime = targetFile.stat.mtime;
        const targetSize = targetFile.stat.size;
        const targetRevBefore = computeVaultRevision(targetTextBefore);
        const targetFm = parseSourceFrontmatter(targetTextBefore).frontmatter ?? {};
        if (!readVerificationsList(app, targetFile, targetFm).msaPaths.includes(msaSourcePath)) return;
        const diskStatus = await hasLiveVerifiedReviewOnDiskFor(targetRefPath, hostTextBefore);
        if (diskStatus === "verified") return;
        if (diskStatus === "unsettled") continue;
        if (msaTFile.stat.mtime !== hostMtime || msaTFile.stat.size !== hostSize
          || targetFile.stat.mtime !== targetMtime || targetFile.stat.size !== targetSize
          || computeVaultRevision(await app.vault.read(msaTFile)) !== hostRevBefore
          || computeVaultRevision(await app.vault.read(targetFile)) !== targetRevBefore) {
          continue;
        }
        try {
          await removeReverseVerificationLink(app, targetFile, msaSourcePath, {
            expectedMtime: targetMtime,
            expectedRevision: targetRevBefore,
            assertCurrent: () => {
              if (msaTFile.stat.mtime !== hostMtime || msaTFile.stat.size !== hostSize) {
                throw new SafeProcessConflictError(msaTFile, hostMtime, msaTFile.stat.mtime);
              }
            },
          });
          if (computeVaultRevision(await app.vault.read(msaTFile)) !== hostRevBefore
            && await hasLiveVerifiedReviewOnDiskFor(targetRefPath) === "verified") {
            await writeReverseVerificationLink(app, targetFile, msaSourcePath).catch(() => {});
          }
          return;
        } catch {
          // Concurrent edit on host or target; retry to re-check whether a passing save landed.
        }
      }
    };
    const cleanupPrunedOtherRefLinks = async (refs: ReadonlySet<string>): Promise<void> => {
      for (const refPath of refs) {
        if (refPath === msaSourcePath || refPath === plasmidPath) continue;
        const stillVerified = [...verifiedSiblingBlockIds].some(id => siblingMetaById.get(id)?.ref === refPath);
        if (stillVerified) continue;
        const otherFile = getVaultFile(refPath);
        if (!otherFile || otherFile.extension.toLowerCase() !== "md") continue;
        await removeReverseLinkIfUnverified(refPath, otherFile).catch(() => {});
      }
    };
    const matchesBoundSnapshot = (
      snap: ReturnType<typeof readFlatMsaSnapshot>,
      expectedHash: string | undefined,
      expectedStatus: string | undefined,
      expectedRefFp: string | undefined,
    ): boolean => {
      if (!snap || snap.status !== expectedStatus || snap.evidenceHash !== expectedHash) return false;
      if (expectedRefFp !== undefined && snap.reviewedReferenceFingerprint !== expectedRefFp) return false;
      if (!expectedHash) return true;
      const sci = /^(fnv1a64:[0-9a-f]{16}):[0-9a-f]{16}$/.exec(expectedHash)?.[1];
      return Boolean(sci && computeSavedSangerReviewEvidenceHash(sci, snap) === expectedHash);
    };
    const pruneStaleSiblings = async (prunedRefs: Set<string>, hostText?: string): Promise<boolean> => {
      if (verifiedSiblingBlockIds.size === 0) return false;
      let blockBodyById: Map<string, string>;
      let hostDiskFm: Record<string, unknown>;
      try {
        const currentHost = hostText ?? await app.vault.read(msaTFile);
        hostDiskFm = parseSourceFrontmatter(currentHost).frontmatter ?? {};
        blockBodyById = new Map(
          sangerReviewBlocks(currentHost)
            .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
            .map(block => [block.blockId, block.body]),
        );
      } catch {
        throw new SafeProcessConflictError(msaTFile, activeHostMtime, msaTFile.stat.mtime);
      }
      let pruned = false;
      for (const id of [...verifiedSiblingBlockIds]) {
        const meta = siblingMetaById.get(id);
        let stillValid = Boolean(meta);
        if (stillValid && meta!.blockBody !== undefined && blockBodyById.get(id) !== meta!.blockBody) {
          stillValid = false;
        }
        if (stillValid) {
          const rec = msaReviewForBlock(hostDiskFm, id, hasMultipleBlocks);
          const snap = rec ? readFlatMsaSnapshot(rec) : null;
          if (!matchesBoundSnapshot(snap, meta!.evidenceHash, "verified", meta!.refFingerprint)) {
            stillValid = false;
          }
        }
        if (stillValid && meta!.sources.length > 0) {
          const sourceStatus = await checkSiblingSources(meta!.sources);
          if (sourceStatus === "unsettled") {
            throw new SafeProcessConflictError(msaTFile, activeHostMtime, msaTFile.stat.mtime);
          }
          if (sourceStatus === "stale") stillValid = false;
        }
        if (stillValid && !meta!.binaryRef && meta!.refFingerprint) {
          const refFile = meta!.ref === plasmidPath ? plasmidTFile : meta!.ref === msaSourcePath ? msaTFile : getVaultFile(meta!.ref);
          if (!refFile) {
            stillValid = false;
          } else {
            let refText: string;
            try {
              refText = await app.vault.read(refFile);
            } catch {
              throw new SafeProcessConflictError(msaTFile, activeHostMtime, msaTFile.stat.mtime);
            }
            const fps = sangerReferenceFingerprints(refText, meta!.ref);
            if (!fps.has(meta!.refFingerprint)) {
              stillValid = false;
            } else if (meta!.hasFeatureScope && (!meta!.refTextRev || computeVaultRevision(refText) !== meta!.refTextRev)) {
              const liveMap = new Map<string, Record<string, unknown>>([[msaSourcePath, hostDiskFm]]);
              let settledFeatureCheck = false;
              for (let attempt = 0; attempt < 3; attempt++) {
                const freshHashes = await loadSangerReviewEvidenceHashes(app, [msaSourcePath], undefined, liveMap);
                if (freshHashes.unsettledPaths?.has(msaSourcePath)) continue;
                settledFeatureCheck = true;
                if (msaReviewState(app, msaSourcePath, meta!.ref, liveMap, () => fps, freshHashes, id) !== "verified") {
                  stillValid = false;
                }
                break;
              }
              if (!settledFeatureCheck) {
                throw new SafeProcessConflictError(msaTFile, activeHostMtime, msaTFile.stat.mtime);
              }
            }
          }
        }
        if (!stillValid) {
          if (meta?.ref) prunedRefs.add(meta.ref);
          verifiedSiblingBlockIds.delete(id);
          verifiedSiblingSameRefIds.delete(id);
          siblingMetaById.delete(id);
          pruned = true;
        }
      }
      return pruned;
    };
    const refreshNewerVerifiedSiblings = async (currentHost: string): Promise<Set<string>> => {
      const staleRefs = new Set<string>();
      const currentFm = parseSourceFrontmatter(currentHost).frontmatter ?? {};
      const liveBlocks = new Map(
        sangerReviewBlocks(currentHost)
          .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
          .map(block => [block.blockId, block.body]),
      );
      const liveBlockIdSet = new Set(liveBlocks.keys());
      const otherRecords = msaReviewRecords(currentFm).filter(record => {
        const id = String(record["molbio-msa-review-block-id"] ?? "");
        return Boolean(id && id !== doc.blockId && !verifiedSiblingBlockIds.has(id));
      });
      for (const record of otherRecords) {
        const ref = msaRecordReference(app, msaSourcePath, record);
        if (ref && ref !== msaSourcePath && ref !== plasmidPath && readFlatMsaSnapshot(record)?.status === "verified") {
          staleRefs.add(ref);
        }
      }
      const candidates = otherRecords.flatMap(record => {
        const id = String(record["molbio-msa-review-block-id"] ?? "");
        const ref = msaRecordReference(app, msaSourcePath, record);
        if (!ref || !isVerifiedSiblingRecord(app, msaSourcePath, ref, record, liveBlockIdSet)) return [];
        return [{ id, ref, record }];
      });
      if (candidates.length === 0) return staleRefs;
      const result = await verifyCandidateSiblings(candidates, currentFm, liveBlocks);
      if (!result.settled) throw new SafeProcessConflictError(msaTFile, lastHostMtime, msaTFile.stat.mtime);
      for (const ref of result.staleRefs) staleRefs.add(ref);
      return staleRefs;
    };
    let lastHostMtime = activeHostMtime;
    const initialPrunedRefs = new Set<string>(priorVerifiedCrossRefs);
    await pruneStaleSiblings(initialPrunedRefs);
    assertCurrent(false);
    // Nothing is written yet, so a reference that changed still stops the save
    // cleanly. Another review's link and prose around the block are not what was
    // reviewed; the bases and the annotations are. The transaction cannot read
    // the reference, so it compares the stat of the copy checked here.
    const separateTextReference = plasmidPath !== msaSourcePath && referenceRevision.kind === "text";
    let checkedReference = { mtime: referenceRevision.mtime, size: referenceRevision.size };
    const referenceMoved = (): boolean => separateTextReference
      && (plasmidTFile.stat.mtime !== checkedReference.mtime || plasmidTFile.stat.size !== checkedReference.size);
    const checkReference = async (): Promise<void> => {
      if (!separateTextReference) return;
      checkedReference = { mtime: plasmidTFile.stat.mtime, size: plasmidTFile.stat.size };
      const text = await app.vault.read(plasmidTFile);
      if (computeVaultRevision(text) === referenceRevision.revision) return;
      const fingerprint = snapshot.reviewedReferenceFingerprint;
      const before = refTextAtStart !== null && fingerprint
        ? sangerReviewedReferenceAnnotations(refTextAtStart, plasmidPath, fingerprint) : null;
      if (before === null || sangerReviewedReferenceAnnotations(text, plasmidPath, fingerprint!) !== before) {
        throw new SangerVerificationSourcesChangedError(plasmidPath);
      }
    };
    for (let hostRetries = 0, referenceRetries = 0; ;) {
      try {
        await checkReference();
        await writeMsaBuiltAgainst(app, msaTFile, plasmidPath, {
          expectedMtime: activeHostMtime,
          expectedRevision: activeHostRevision,
          assertCurrent: () => {
            assertCurrent(false);
            if (referenceMoved()) throw new SafeProcessConflictError(plasmidTFile, checkedReference.mtime, plasmidTFile.stat.mtime);
          },
          snapshot,
          multipleBlocks: hasMultipleBlocks,
          verifiedSiblingBlockIds,
          expectedOwnBlockRecordSignature: startOwnBlockRecordSignature,
        });
        break;
      } catch (err) {
        if (!(err instanceof SafeProcessConflictError)) throw err;
        if (separateTextReference && err.file === plasmidTFile) {
          // Only the reference was rewritten: check it again, and the other blocks' verdicts on it.
          if (referenceRetries++ >= 3) throw err;
          await pruneStaleSiblings(initialPrunedRefs);
          continue;
        }
        if (hostRetries++ >= 2) throw err;
        const latestHost = await app.vault.read(msaTFile);
        if (!isConcurrentSiblingReviewOnlyHostChange(hostTextAtStart, latestHost, doc.blockId, currentBlockBody, hasMultipleBlocks, app, msaSourcePath)) {
          throw err;
        }
        await assertSangerSourceRevisions(app, nonRefNonHostSources);
        activeHostMtime = msaTFile.stat.mtime;
        activeHostRevision = computeVaultRevision(latestHost);
        lastHostMtime = activeHostMtime;
        const refreshed = await refreshNewerVerifiedSiblings(latestHost);
        for (const ref of refreshed) initialPrunedRefs.add(ref);
        await pruneStaleSiblings(initialPrunedRefs, latestHost);
        assertCurrent(false);
      }
    }
    lastHostMtime = msaTFile.stat.mtime;
    await cleanupPrunedOtherRefLinks(initialPrunedRefs);
    let currentBlockInvalidated = false;
    let currentSourcesStale = false;
    let currentSourcesStaleError: unknown = null;
    let anySiblingPruned = false;
    const isCurrentBlockIntact = (currentHost: string): boolean => {
      const blocks = new Map(
        sangerReviewBlocks(currentHost)
          .filter((block): block is typeof block & { blockId: string } => Boolean(block.blockId))
          .map(block => [block.blockId, block.body]),
      );
      if (doc.blockId && currentBlockBody !== undefined && blocks.get(doc.blockId) !== currentBlockBody) return false;
      const diskFm = parseSourceFrontmatter(currentHost).frontmatter ?? {};
      const rec = msaReviewForBlock(diskFm, doc.blockId, hasMultipleBlocks);
      if (!rec || msaRecordReference(app, msaSourcePath, rec) !== plasmidPath) return false;
      const snap = readFlatMsaSnapshot(rec);
      return matchesBoundSnapshot(snap, snapshot.evidenceHash, snapshot.status, snapshot.reviewedReferenceFingerprint);
    };
    const removeStaleReverseLinkIfUnverified = async (): Promise<void> => {
      await removeReverseLinkIfUnverified(plasmidPath, plasmidTFile);
    };
    const reconcileAfterWrite = async (): Promise<boolean> => {
      let changed = false;
      let casRetries = 0;
      for (let pass = 0; pass < 8; pass++) {
        const currentHost = await app.vault.read(msaTFile);
        const currentRev = computeVaultRevision(currentHost);
        const intact = isCurrentBlockIntact(currentHost);
        const prunedRefs = new Set<string>();
        const pruned = await pruneStaleSiblings(prunedRefs, currentHost);
        if (pruned) anySiblingPruned = true;
        let currentStaleNow = false;
        if (!currentSourcesStale && gate.status === "verified") {
          try {
            if (nonRefNonHostSources.length > 0) await assertSangerSourceRevisions(app, nonRefNonHostSources);
            if (snapshot.reviewedReferenceFingerprint && (plasmidPath === msaSourcePath || plasmidTFile.extension.toLowerCase() === "md")) {
              const refText = plasmidPath === msaSourcePath ? currentHost : await app.vault.read(plasmidTFile);
              if (!sangerReferenceFingerprints(refText, plasmidPath, reviewedDocForCheck).has(snapshot.reviewedReferenceFingerprint)) {
                throw new SangerVerificationSourcesChangedError(plasmidPath);
              }
            }
          } catch (err) {
            currentSourcesStale = true;
            currentSourcesStaleError ??= err;
            currentStaleNow = true;
          }
        }
        await cleanupPrunedOtherRefLinks(prunedRefs);
        if (!intact) {
          currentBlockInvalidated = true;
          throw new SafeProcessConflictError(msaTFile, lastHostMtime, msaTFile.stat.mtime);
        }
        const refreshedStaleRefs = await refreshNewerVerifiedSiblings(currentHost);
        await cleanupPrunedOtherRefLinks(refreshedStaleRefs);
        if (!pruned && !currentStaleNow) return changed;
        changed = true;
        // Marking a verdict out of date rewrites the section: leave a person's edit
        // to it alone and report the change instead.
        if (msaReviewSectionHandEdited(currentHost, snapshot, doc.blockId)) {
          throw new SafeProcessConflictError(msaTFile, lastHostMtime, msaTFile.stat.mtime);
        }
        try {
          await writeMsaBuiltAgainst(app, msaTFile, plasmidPath, {
            expectedRevision: currentRev,
            snapshot,
            multipleBlocks: hasMultipleBlocks,
            verifiedSiblingBlockIds,
            currentSnapshotOutdated: currentSourcesStale,
          });
          lastHostMtime = msaTFile.stat.mtime;
        } catch (err) {
          if (err instanceof SafeProcessConflictError && casRetries < 3) {
            const latestHost = await app.vault.read(msaTFile);
            if (isCurrentBlockIntact(latestHost)) {
              casRetries++;
              continue;
            }
          }
          throw err;
        }
      }
      throw new SafeProcessConflictError(msaTFile, lastHostMtime, msaTFile.stat.mtime);
    };
    try {
      await reconcileAfterWrite();
    } catch (err) {
      if (verifiedSiblingSameRefIds.size === 0
        && (currentBlockInvalidated || currentSourcesStale || (anySiblingPruned && gate.status !== "verified"))) {
        await removeStaleReverseLinkIfUnverified();
      }
      throw err;
    }
    if (currentSourcesStale) {
      if (verifiedSiblingSameRefIds.size === 0) await removeStaleReverseLinkIfUnverified();
      throw currentSourcesStaleError ?? new SangerVerificationSourcesChangedError(plasmidPath);
    }
    if (plasmidPath !== msaSourcePath && plasmidTFile.extension.toLowerCase() === "md") {
      try {
        let wrotePositive = false;
        let hostRevBeforeRefWrite = "";
        for (let attempt = 0; attempt < 3; attempt++) {
          if (nonRefNonHostSources.length > 0) await assertSangerSourceRevisions(app, nonRefNonHostSources);
          assertCurrent(false);
          const currentRefMtime = plasmidTFile.stat.mtime;
          const currentRefText = await app.vault.read(plasmidTFile);
          const currentRefRev = computeVaultRevision(currentRefText);
          if (snapshot.reviewedReferenceFingerprint) {
            if (!sangerReferenceFingerprints(currentRefText, plasmidPath, reviewedDocForCheck).has(snapshot.reviewedReferenceFingerprint)) {
              throw new SangerVerificationSourcesChangedError(plasmidPath);
            }
          } else if (currentRefRev !== referenceRevision.revision) {
            throw new SangerVerificationSourcesChangedError(plasmidPath);
          }
          await reconcileAfterWrite();
          if (currentSourcesStale) throw currentSourcesStaleError ?? new SangerVerificationSourcesChangedError(plasmidPath);
          let writePositive = gate.status === "verified" || verifiedSiblingSameRefIds.size > 0;
          if (!writePositive) {
            const diskStatus = await hasLiveVerifiedReviewOnDiskFor(plasmidPath);
            if (diskStatus === "verified") writePositive = true;
            else if (diskStatus === "unsettled") throw new SafeProcessConflictError(msaTFile, lastHostMtime, msaTFile.stat.mtime);
          }
          const hostMtimeBeforeRefWrite = msaTFile.stat.mtime;
          const hostSizeBeforeRefWrite = msaTFile.stat.size;
          hostRevBeforeRefWrite = computeVaultRevision(await app.vault.read(msaTFile));
          wrotePositive = writePositive;
          const writeLink = writePositive ? writeReverseVerificationLink : removeReverseVerificationLink;
          try {
            await writeLink(app, plasmidTFile, msaSourcePath, {
              expectedMtime: currentRefMtime,
              expectedRevision: currentRefRev,
              assertCurrent: () => {
                assertCurrent(false);
                if (!writePositive && (msaTFile.stat.mtime !== hostMtimeBeforeRefWrite || msaTFile.stat.size !== hostSizeBeforeRefWrite)) {
                  throw new SafeProcessConflictError(msaTFile, hostMtimeBeforeRefWrite, msaTFile.stat.mtime);
                }
              },
            });
            break;
          } catch (err) {
            if (err instanceof SafeProcessConflictError && attempt < 2) continue;
            throw err;
          }
        }
        await reconcileAfterWrite();
        if (!wrotePositive && computeVaultRevision(await app.vault.read(msaTFile)) !== hostRevBeforeRefWrite
          && await hasLiveVerifiedReviewOnDiskFor(plasmidPath) === "verified") {
          await writeReverseVerificationLink(app, plasmidTFile, msaSourcePath).catch(() => {});
        }
        if (verifiedSiblingSameRefIds.size === 0 && (currentSourcesStale || (anySiblingPruned && gate.status !== "verified"))) {
          await removeStaleReverseLinkIfUnverified();
        }
        if (currentSourcesStale) throw currentSourcesStaleError ?? new SangerVerificationSourcesChangedError(plasmidPath);
      } catch {
        try {
          await reconcileAfterWrite();
        } catch {
          // Host changed externally or reconcile failed; avoid overwriting the host note.
        }
        if (verifiedSiblingSameRefIds.size === 0
          && (gate.status !== "verified" || currentBlockInvalidated || currentSourcesStale)) {
          await removeStaleReverseLinkIfUnverified();
        }
        needsReload = true;
        notify.warn("The alignment review was saved, but its reference link could not be updated. Reload and review again to finish.");
        return;
      }
    }
    doc.reviewSnapshot = snapshot;
    doc.differenceDecisions = snapshot.differenceDecisions ?? [];
    complete = true;
    notify.ok(sangerSavedReviewNotice(gate));
    if (btn.isConnected) {
      btn.classList.toggle("is-verified", gate.status === "verified");
      btn.classList.add("is-active");
      const icon = btn.querySelector(".molbio-smsa-header-btn-icon");
      if (icon) icon.textContent = gate.status === "verified" ? "✓" : gate.status === "warning" ? "!" : "";
      const hint = `Saved verdict: ${gate.verdictLabel}. Review again to change decisions or the span.`;
      setHint(btn, hint);
      btn.setAttribute("aria-label", hint);
      if (label) label.textContent = gate.status === "verified" ? "Review again" : gate.verdictLabel;
    }
  } catch (error) {
    if (error instanceof AlignmentReviewChangedError) {
      notify.warn(error.message);
    } else if (
      error instanceof SafeProcessConflictError
      || error instanceof AtomicVaultTextConflictError
      || error instanceof SangerVerificationSourcesChangedError
    ) {
      needsReload = true;
      notify.warn(error instanceof SangerVerificationSourcesChangedError
        ? error.message
        : "A source changed. Reload the alignment and review the current sources before saving verification.");
    } else {
      notify.error("Save alignment review", error);
    }
  } finally {
    btn.classList.remove("is-writing");
    btn.removeAttribute("aria-busy");
    btn.disabled = false;
    if (complete) args.onSaved?.();
    if (!complete) {
      if (label) label.textContent = needsReload ? "Save review" : previousLabel;
      if (needsReload) args.onSourcesChanged?.();
    }
  }
}
