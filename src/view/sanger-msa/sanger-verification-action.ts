import type { App, TFile } from "obsidian";
import {
  alignmentConfidence,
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
  readMsaVerificationSnapshot, msaReviewRecords, readFlatMsaSnapshot,
  writeMsaBuiltAgainst,
  writeReverseVerificationLink,
  removeReverseVerificationLink,
} from "../../vault-metadata";
import { SafeProcessConflictError } from "../../util/frontmatter-safe";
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

  let writing = false;
  const assertCurrent = (): void => {
    if (
      (!writing && !btn.isConnected)
      || doc.blockId !== snapshot.blockId
      || JSON.stringify(sangerReviewSpanChoices(doc)) !== featureContext
      || computeSangerVerificationEvidenceHash(doc) !== reviewedHash
    ) throw new AlignmentReviewChangedError();
    if (
      msaTFile.path !== msaSourcePath
      || plasmidTFile.path !== plasmidPath
      || app.vault.getAbstractFileByPath(msaSourcePath) !== msaTFile
      || app.vault.getAbstractFileByPath(plasmidPath) !== plasmidTFile
    ) throw new SangerVerificationSourcesChangedError(msaSourcePath);
    // These files are not changed by our forward-link write. Check them again
    // inside each target transaction, after any queueing in vault.process.
    assertSangerSourceRevisionStats(app, reviewedSources.filter((source) => source.path !== msaSourcePath));
  };
  const label = btn.querySelector<HTMLElement>(".molbio-smsa-header-btn-label");
  btn.disabled = true;
  btn.classList.add("is-writing");
  btn.setAttribute("aria-busy", "true");
  if (label) label.textContent = "Reviewing…";
  let complete = false;
  let needsReload = false;
  try {
    await assertSangerSourceRevisions(app, reviewedSources);
    assertCurrent();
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
    assertCurrent();
    await assertSangerSourceRevisions(app, reviewedSources);
    assertCurrent();
    if (label) label.textContent = "Saving…";
    writing = true;
    await writeMsaBuiltAgainst(app, msaTFile, plasmidPath, {
      expectedMtime: hostRevision.mtime,
      expectedRevision: hostRevision.revision,
      assertCurrent,
      snapshot, multipleBlocks: doc.multipleBlocks,
    });
    if (plasmidPath !== msaSourcePath && plasmidTFile.extension.toLowerCase() === "md") {
      try {
        await assertSangerSourceRevisions(app, reviewedSources.filter((source) => source.path !== msaSourcePath));
        assertCurrent();
        const siblingPass = doc.multipleBlocks && msaReviewRecords(app.metadataCache.getFileCache(msaTFile)?.frontmatter ?? {})
          .some(record => record.built_against === plasmidPath && record["molbio-msa-review-block-id"] !== doc.blockId
            && readFlatMsaSnapshot(record)?.status === "verified");
        const writeLink = gate.status === "verified" || siblingPass ? writeReverseVerificationLink : removeReverseVerificationLink;
        await writeLink(app, plasmidTFile, msaSourcePath, {
          expectedMtime: referenceRevision.mtime,
          expectedRevision: referenceRevision.revision,
          assertCurrent,
        });
      } catch {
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
    } else if (error instanceof SafeProcessConflictError || error instanceof SangerVerificationSourcesChangedError) {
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
      if (label) label.textContent = "Save review";
      if (needsReload) args.onSourcesChanged?.();
    }
  }
}
