/**
 * Scientific verification gate for Sanger MSA.
 *
 * Pure computation: no Obsidian or DOM dependencies. Incomplete or discrepant
 * evidence may be saved as a warning review. Confirming that save does not
 * accept differences or establish whole-reference verification.
 */

import {
  alignmentConfidence,
  computeSangerVerificationEvidenceHash,
  isAcceptedAlignment,
  SANGER_MSA_REVIEW_EVIDENCE_VERSION,
  type SangerAlignmentConfidence,
  type SangerMSADocument,
  type SangerRead,
} from "../../plasmid/sanger-msa";
import type { MsaVerificationSnapshot } from "../../vault-metadata";
import {
  defaultSangerReviewedSpan,
  resolveSangerDifferences,
  sangerReadErrorAllowed,
  sangerReadErrorEvidence,
  sangerReviewedColumns,
  sangerDifferenceInSpan,
  sangerPositionInSpan,
  sangerReviewedSpanLabel,
  sangerVerdictLabel,
  sangerVerificationVerdict,
  sangerEvidenceBases,
  sangerCoverageSpans,
  sangerCoverageSummary,
  sangerCoveragePercent,
  sangerScopedVerdict,
  parseSangerDifferenceKey,
  type MolBioVerificationStatus,
  type SangerDifferenceDecision,
  type SangerReviewedSpan,
} from "../../plasmid/identity";
import { computeSangerDocumentConsensus, sangerReadErrorSupport } from "../../plasmid/sanger-consensus";
export { sangerReadErrorKeys } from "../../plasmid/sanger-consensus";

import { analyzeProteinConsequences, canonicalAlignmentFromSanger } from "../../plasmid/protein-consequence";

/** A codon can have several observed changes, or belong to overlapping CDS features. */
export function sangerProteinImpacts(template: SangerMSADocument["template"], alignment: SangerRead["alignment"]): Map<number, string[]> {
  const impacts = new Map<number, string[]>();
  const features = template.features.filter(feature => feature.kind.toLowerCase() === "cds");
  if (!features.length || alignment.templateStart < 1) return impacts;
  const report = analyzeProteinConsequences({
    reference: { ...template, length: template.sequence.length, features: features.map(feature => ({ ...feature, type: "CDS" })) },
    alignment: canonicalAlignmentFromSanger(alignment),
  });
  for (const cds of report.cds) {
    const add = (columns: readonly number[], impact: string): void => {
      for (const column of columns) {
        const label = `${cds.featureName} · ${impact}`;
        const labels = impacts.get(column) ?? [];
        if (!labels.includes(label)) labels.push(label);
        impacts.set(column, labels);
      }
    };
    for (const event of cds.events) {
      const kind = event.kind === "frameshift" ? "Frameshift" : event.kind === "in-frame-indel" ? "In-frame indel" : "Uncertain";
      add(event.alignmentColumns, `${kind} ${event.type === "insertion" ? "+" : "-"}${event.length} bp`);
    }
    for (const call of cds.calls) {
      if (call.kind === "frameshift" || call.kind === "in-frame-indel") continue;
      const kind = { synonymous: "Silent", missense: "Missense", nonsense: "STOP", "start-loss": "Start loss", "stop-loss": "Stop loss", indeterminate: "Uncertain" }[call.kind];
      add(call.alignmentColumns, call.kind === "indeterminate" ? kind :
        `${kind} ${call.referenceAa ?? "?"}${call.aaIndex}${call.kind === "synonymous" ? "=" : call.observedAa ?? "?"}`);
    }
  }
  return impacts;
}

export const MIN_SANGER_VERIFICATION_TEMPLATE_COVERAGE = 0.8;
export { MIN_SANGER_VERIFICATION_MEAN_QUALITY } from "../../plasmid/identity";
export const MIN_SANGER_VERIFICATION_INFORMATIVE_BASES = 20;

export interface SangerVerificationGate {
  allowed: boolean;
  status: MolBioVerificationStatus;
  ambiguousCalls: number;
  /** Bounded exact findings for the saved review; total counts are never capped. */
  differences: string[];
  omittedFindings: number;
  /** All distinct difference sites, with the reads that show each. */
  /** `readErrorAllowed`: reads spanning the site call the reference base at least as often as reads show the difference. */
  /** `readErrorTie`: those two counts are equal, so the review names the tie. */
  differenceSites: Array<{ key: string; reads: number; readErrorAllowed: boolean; readErrorTie?: boolean; proteinImpacts?: string[] }>;
  /** Decisions that apply to a site in this review. */
  decisions: SangerDifferenceDecision[];
  acceptedDifferences: number;
  readErrors: number;
  rejectedDifferences: number;
  /** Difference calls the scientist has not accepted. */
  unresolvedDifferences: number;
  reviewedSpan: SangerReviewedSpan | null;
  reviewedSpanLabel?: string;
  outsideSpanDifferences: number;
  verdictLabel: string;
  requiresConfirmation: boolean;
  /** Accepted alignments with measured Q20 calls. */
  accepted: number;
  weak: number;
  unaligned: number;
  /** Measured Q20 reference-aligned calls, summed across reads. */
  informativeBases: number;
  variantCalls: number;
  consensusDisagreements: number;
  /** Where Q20 evidence disagrees with the accepted result, naming the first
   * such read: "at 251: read F2 calls C". */
  conflicts: string[];
  /** Accepted alleles without exact Q20 support. */
  evidenceGaps: string[];
  templateCoverage: number;
  templateLength: number;
  coveredReferenceSpans: Array<{ start: number; end: number }>;
  intervalSummary: string;
  scopeSummary: string;
  warningReasons: string[];
  summary: string;
}

/** Low-level hash comparison for a resolved document. Saved-review surfaces
 * use msaReviewState with saved evidence, so live edits stay distinct. */
export function isSangerVerificationEvidenceFresh(
  snapshot: MsaVerificationSnapshot | null | undefined,
  doc: SangerMSADocument,
): boolean {
  return snapshot?.evidenceVersion === SANGER_MSA_REVIEW_EVIDENCE_VERSION
    && snapshot.evidenceHash === computeSangerVerificationEvidenceHash(doc, snapshot);
}

/** A span a verdict can cover: inside the reference, crossing the origin only when it is circular. */
function validReviewedSpan(span: SangerReviewedSpan | null | undefined, doc: SangerMSADocument): SangerReviewedSpan | null {
  const length = doc.template.sequence.length;
  return span && span.start >= 1 && span.end >= 1 && span.start <= length && span.end <= length
    && (span.end >= span.start || doc.template.topology === "circular") ? { start: span.start, end: span.end } : null;
}

/** Spans a scientist can review: the whole reference, or one annotated feature. */
export function sangerReviewSpanChoices(
  doc: SangerMSADocument,
): Array<{ label: string; span: SangerReviewedSpan | null }> {
  const length = doc.template.sequence.length;
  const choices: Array<{ label: string; span: SangerReviewedSpan | null }> = [
    { label: `Whole reference (1–${length})`, span: null },
  ];
  for (const feature of doc.template.features) {
    if (choices.length > 40) break;
    if (feature.kind === "source" || !validReviewedSpan(feature, doc)) continue;
    if (feature.start === 1 && feature.end === length) continue;
    choices.push({ label: `${feature.name} (${feature.start}–${feature.end})`, span: { start: feature.start, end: feature.end } });
  }
  return choices;
}

/** The insert feature when there is exactly one; otherwise the whole reference. */
export function defaultSangerReviewSpan(doc: SangerMSADocument): SangerReviewedSpan | null {
  return defaultSangerReviewedSpan(doc.template.features, doc.template.sequence.length);
}

/** A neutral label for reads that supply no measured Q20 calls. */
export function sangerReadNonEvidenceLabel(read: SangerRead): string {
  const a = read.alignment;
  if (!read.trace || read.trace.synthesized) {
    return !read.trace && a.alignedRead.toUpperCase() === a.alignedTemplate.toUpperCase()
      ? "Reference, not evidence" : "No trace";
  }
  return /[ACGT]/i.test(sangerEvidenceBases(a.alignedRead, read.quality, a.readStart, true, a.readReversed))
    ? "" : "Low quality";
}

export function assessSangerVerification(
  doc: SangerMSADocument,
  opts: { includeProtein?: boolean; decisions?: readonly SangerDifferenceDecision[]; reviewedSpan?: SangerReviewedSpan | null } = {},
): SangerVerificationGate {
  const templateLength = doc.template.sequence.length;
  const span = validReviewedSpan(opts.reviewedSpan, doc);
  const counts = confidenceCounts(doc);
  const acceptedReads = doc.reads.filter(
    (read) => !read.viewState.hidden && isAcceptedAlignment(read.alignment),
  );
  const warningReasons: string[] = doc.missingReadNames?.length ? [`Read missing: ${doc.missingReadNames.join(", ")}`] : [];
  const evidenceReads = acceptedReads.map((read) => {
    const a = read.alignment;
    const measured = !!read.trace && !read.trace.synthesized;
    const bases = sangerEvidenceBases(a.alignedRead, read.quality, a.readStart, measured, a.readReversed);
    if (bases.includes("?")) {
      const low = bases.split("?").length - 1;
      const total = bases.replace(/-/g, "").length;
      const label = !read.trace && a.alignedRead.toUpperCase() === a.alignedTemplate.toUpperCase()
        ? "reference, not evidence" : !measured ? "no trace: not evidence"
        : low === total ? "low quality: not evidence" : `${low} of ${total} calls below Q20`;
      warningReasons.push(`${read.name}: ${label}`);
    }
    return { ...read, alignment: { ...a, alignedRead: bases } };
  });
  const { walks } = sangerReadErrorSupport(acceptedReads, templateLength);
  const { support } = sangerReadErrorSupport(evidenceReads, templateLength, true);
  const reference = { topology: doc.template.topology, length: templateLength };
  const decisions = (opts.decisions ?? doc.differenceDecisions)?.filter((d) => d.decision !== "read-error" || sangerReadErrorAllowed(d.key, support, reference));
  // A call marked Read error gives no vote, so the consensus shows what the other reads support.
  const consensus = computeSangerDocumentConsensus({ ...doc, reads: evidenceReads, options: { ...doc.options, consensusOnly: false }, differenceDecisions: decisions ?? [] }, true);
  const evidenceCount = acceptedReads.filter((read) => !sangerReadNonEvidenceLabel(read)).length;
  const informativeBases = evidenceReads.reduce(
    (sum, read) => sum + countInformativeAlignmentColumns(read.alignment), 0,
  );
  const differences: string[] = [];
  let findingCount = 0;
  const decisionByKey = new Map(decisions?.map((d) => [d.key, d.decision]));
  const differenceKeys: string[] = [];
  const impactsBySite = new Map<string, Set<string>>();
  const readsBySite = new Map<string, number>();
  // An N counts unless another accepted read gives that base a definite consensus call. Reads
  // sharing an N at one reference base count once; each inserted N counts on its own.
  const ambiguousSites = new Set<string>();
  for (const [readIndex, read] of acceptedReads.entries()) {
    const a = read.alignment;
    const reviewed = sangerReviewedColumns(a.alignedRead, a.alignedTemplate, a.templateStart, templateLength, span);
    for (const finding of reviewed.findings) {
      if (finding.kind === "ambiguous" && (!/^[ACGT]$/i.test(a.alignedTemplate[finding.column])
        || !/^[ACGT]$/i.test(consensus.bases[finding.position - 1] ?? ""))) {
        ambiguousSites.add(/^[ACGTN]$/i.test(a.alignedTemplate[finding.column] ?? "") ? `${finding.position}` : `${readIndex}+${finding.column}`);
      }
    }
    const all = walks[readIndex];
    if (opts.includeProtein && all.keys.length) {
      const impacts = sangerProteinImpacts(doc.template, evidenceReads[readIndex].alignment);
      for (const finding of all.findings) {
        const labels = impacts.get(finding.column);
        if (!finding.key || !labels?.length) continue;
        const group = impactsBySite.get(finding.key) ?? new Set<string>();
        for (const label of labels) group.add(label);
        impactsBySite.set(finding.key, group);
      }
    }
    findingCount += all.findings.length;
    differenceKeys.push(...all.keys);
    for (const key of new Set(all.keys)) readsBySite.set(key, (readsBySite.get(key) ?? 0) + 1);
    for (const { position, column: i, kind, key: findingKey } of all.findings) {
      if (differences.length >= 500) break;
      const key = findingKey ?? `${position}:${a.alignedTemplate[i]}>${a.alignedRead[i] ?? "-"}`;
      const coordinate = kind === "insertion" ? `after ${position} (+${a.alignedRead[i]})` : `reference ${position}`;
      differences.push(`${JSON.stringify(read.name)}: ${coordinate}, column ${i + 1}, ${kind} ${a.alignedTemplate[i]} → ${a.alignedRead[i] ?? "-"}${decisionByKey.get(key) === "read-error" ? " (read error)" : ""}${!sangerDifferenceInSpan(key, span) ? " (outside the span)" : ""}`);
    }
  }
  const ambiguousCalls = ambiguousSites.size;
  const resolved = resolveSangerDifferences(differenceKeys.filter((key) => sangerDifferenceInSpan(key, span)), decisions);
  const allResolved = resolveSangerDifferences(differenceKeys, decisions);
  const readErrorKeys = new Set(allResolved.decisions.filter((d) => d.decision === "read-error").map((d) => d.key));
  const variantCalls = differenceKeys.filter((key) => !readErrorKeys.has(key)).length;
  const outsideSpanDifferences = [...readsBySite.keys()].filter((key) => !sangerDifferenceInSpan(key, span) && !readErrorKeys.has(key)).length;
  const reviewedSpanLabel = span ? sangerReviewedSpanLabel(span, doc.template.features) : undefined;
  const { conflicts: conflictSet, evidenceGaps: evidenceGapSet, deleted } = sangerEvidenceConflicts(evidenceReads, templateLength, span,
    new Set(allResolved.decisions.filter((d) => d.decision === "accepted").map((d) => d.key)), readErrorKeys);
  // A base an accepted deletion removes is covered where Q20 calls flank the gap.
  const coverage = consensus.coverage.map((depth, index) => depth || (deleted.has(index + 1) ? 1 : 0));
  // A read error never clears a consensus disagreement; only an accepted change does.
  const acceptedPositions = new Set(resolved.decisions
    .filter((d) => d.decision === "accepted").map((d) => Number(d.key.split(":")[0])));
  const spanStart = span?.start ?? 1;
  // A span across the origin runs from its start to the end of the reference, then from base 1.
  const spanLength = span ? (span.end - span.start + templateLength) % templateLength + 1 : templateLength;
  let coveredPositions = 0;
  for (let i = 0; i < spanLength; i++) if ((coverage[(spanStart - 1 + i) % templateLength] ?? 0) > 0) coveredPositions++;
  const templateCoverage = spanLength > 0 ? coveredPositions / spanLength : 0;
  const consensusDisagreements = consensus.disagreements.filter((position) =>
    sangerPositionInSpan(position, span) && !acceptedPositions.has(position)).length;
  const coveredReferenceSpans = sangerCoverageSpans(coverage);
  const intervalSummary = sangerCoverageSummary(coveredReferenceSpans, templateLength);
  const scopeSummary = intervalSummary + (span ? `; reviewed span ${span.start}–${span.end}` : "");
  if (counts.weak > 0 || counts.unaligned > 0) {
    warningReasons.push([counts.weak ? `${counts.weak} weak` : "", counts.unaligned ? `${counts.unaligned} unaligned` : ""].filter(Boolean).join(" and ")
      + ` read${Math.max(counts.weak, counts.unaligned) === 1 ? "" : "s"} excluded`);
  }
  if (resolved.unresolved > 0) {
    const n = resolved.unresolved;
    warningReasons.push(`${n} sequence difference${n === 1 ? "" : "s"} in accepted reads`
      + (resolved.rejected > 0 ? `, ${resolved.rejected} rejected` : ""));
  }
  if (ambiguousCalls > 0) {
    warningReasons.push(`${ambiguousCalls} N call${ambiguousCalls === 1 ? "" : "s"} without a definite consensus call; check their peaks before saving`);
  }
  const conflicts = [...conflictSet].sort((x, y) => x[0] - y[0]).map(([, label]) => label);
  const evidenceGaps = [...evidenceGapSet].sort((x, y) => x[0] - y[0]).flatMap(([, labels]) => labels);
  if (evidenceGaps.length > 0) {
    warningReasons.push(`Insufficient Q20 evidence ${evidenceGaps.join(", ")}; inspect the peaks before saving`);
  }
  if (conflicts.length > 0) {
    warningReasons.push(`Reads disagree ${conflicts.join(", ")}; check the peaks before saving`);
  }
  if (consensusDisagreements > 0) {
    const count = consensusDisagreements;
    warningReasons.push(`${count} consensus difference${count === 1 ? "" : "s"} from the reference`);
  }
  // Coverage is measured on the reviewed span (the insert or the scientist's
  // choice) when there is one, so a clean insert-sized review gets no warning.
  const covered = span ? `Coverage of reviewed span ${span.start}–${span.end}` : "Reference coverage";
  if (templateCoverage < 1) {
    warningReasons.push(`${covered} ${templateCoverage < MIN_SANGER_VERIFICATION_TEMPLATE_COVERAGE
      ? `below ${MIN_SANGER_VERIFICATION_TEMPLATE_COVERAGE * 100}%` : "is incomplete"}`);
  }

  const allowed = !doc.missingReadNames?.length && evidenceCount > 0
    && informativeBases >= MIN_SANGER_VERIFICATION_INFORMATIVE_BASES;
  // Any difference opens the review, so an accepted one can be reconsidered.
  const requiresConfirmation = allowed && (warningReasons.length > 0 || differenceKeys.length > 0);
  const status = sangerVerificationVerdict({
    accepted: allowed,
    completeReference: templateCoverage === 1,
    differences: resolved.unresolved,
    ambiguousCalls,
    conflicts: conflicts.length + evidenceGaps.length,
  });
  return {
    allowed,
    status,
    ambiguousCalls,
    differences,
    omittedFindings: findingCount - differences.length,
    differenceSites: [...readsBySite].map(([key, reads]) => {
      const evidence = sangerReadErrorEvidence(key, support, reference);
      return { key, reads, ...(impactsBySite.has(key) ? { proteinImpacts: [...impactsBySite.get(key)!] } : {}), readErrorAllowed: evidence.allowed,
        ...(evidence.allowed && evidence.calling === evidence.showing ? { readErrorTie: true } : {}) };
    }),
    decisions: allResolved.decisions,
    outsideSpanDifferences,
    reviewedSpanLabel,
    acceptedDifferences: resolved.accepted,
    readErrors: allResolved.readErrors,
    rejectedDifferences: resolved.rejected,
    unresolvedDifferences: resolved.unresolved,
    reviewedSpan: span,
    verdictLabel: sangerVerdictLabel(status, resolved.unresolved, resolved.accepted, {
      reviewedSpan: span, reviewedSpanLabel, outsideSpanDifferences,
      readErrors: allResolved.readErrors, conflicts, evidenceGaps,
    }),
    requiresConfirmation,
    accepted: evidenceCount,
    weak: counts.weak,
    unaligned: counts.unaligned,
    informativeBases,
    variantCalls,
    consensusDisagreements,
    conflicts,
    evidenceGaps,
    templateCoverage,
    templateLength,
    coveredReferenceSpans,
    intervalSummary,
    scopeSummary,
    warningReasons,
    summary:
      `Evidence reads: ${evidenceCount}; ${counts.weak} weak, ${counts.unaligned} unaligned; `
      + `${informativeBases.toLocaleString()} evidence bp, ${sangerCoveragePercent(templateCoverage)} coverage${span ? ` of ${span.start}–${span.end}` : ""}; `
      + `${variantCalls} difference${variantCalls === 1 ? "" : "s"} (${resolved.accepted} accepted), ${ambiguousCalls} ambiguous`
      + (evidenceGaps.length ? `; ${evidenceGaps.length} accepted difference${evidenceGaps.length === 1 ? "" : "s"} without Q20 support` : ""),
  };
}

export { sangerCoveragePercent };

/**
 * The verdict line that leads the review: what limits a pass comes first.
 * Incomplete coverage reads "Warning: Q20 calls cover 40.4% of the reference".
 */
export function sangerVerdictHeadline(gate: SangerVerificationGate): { text: string; tone: "ok" | "warning" } {
  if (gate.status === "verified") {
    // A span verdict reads as the construct's Relations line does: "Verified over 96–161 (66 of 815 bp)".
    const span = gate.reviewedSpan;
    const prefix = span ? `Verified over ${gate.reviewedSpanLabel ?? sangerReviewedSpanLabel(span)}` : "";
    if (!span || !gate.verdictLabel.startsWith(prefix)) return { text: gate.verdictLabel, tone: "ok" };
    const feature = gate.reviewedSpanLabel?.match(/^(.*) \d+\.\.\d+$/)?.[1];
    const named = feature && feature !== "reference" ? ` ${feature}` : "";
    const scoped = sangerScopedVerdict("Verified", span, gate.templateLength).replace(/^Verified over/, `Verified over${named}`);
    return { text: scoped + gate.verdictLabel.slice(prefix.length), tone: "ok" };
  }
  if (!gate.allowed) {
    return { text: gate.accepted === 0 ? "Unverified: no read gives Q20 evidence" : "Unverified: too few Q20 calls", tone: "warning" };
  }
  const label = gate.verdictLabel.split(";")[0];
  const scope = gate.reviewedSpan ? `span ${gate.reviewedSpan.start}–${gate.reviewedSpan.end}` : "the reference";
  return {
    text: label !== "Warning" ? label
      : gate.templateCoverage < 1 ? `Warning: Q20 calls cover ${sangerCoveragePercent(gate.templateCoverage)} of ${scope}`
      : `Warning: ${gate.ambiguousCalls} N call${gate.ambiguousCalls === 1 ? "" : "s"} to check`,
    tone: "warning",
  };
}

/**
 * Every Q20 evidence call must agree, base for base and gap for gap, with the
 * accepted result: the reference with each accepted change applied. Calls below
 * Q20 and calls marked Read error are not evidence; a gap is evidence when Q20
 * calls flank it. Where accepted changes compete at a site, the commonest that
 * Q20 calls show is the result. Each accepted allele needs exact support:
 * a Q20 base or complete inserted run, or a gap flanked by Q20 bases.
 * Evidenced, accepted deletions also count as covered reference bases.
 */
function sangerEvidenceConflicts(
  reads: readonly SangerRead[], templateLength: number, span: SangerReviewedSpan | null,
  accepted: ReadonlySet<string>, readErrors: ReadonlySet<string>,
): { conflicts: Map<number, string>; evidenceGaps: Map<number, string[]>; deleted: Set<number> } {
  // Sites: base p, or p + 0.5 for the inserted run after it. Each holds the accepted calls,
  // then each evidence read's call there: a base, "-", or the run ("?" below Q20).
  const options = new Map<number, Set<string>>();
  for (const key of accepted) {
    const parsed = parseSangerDifferenceKey(key);
    if (!parsed) continue;
    const site = parsed.position + (parsed.kind === "insertion" ? 0.5 : 0);
    options.set(site, (options.get(site) ?? new Set<string>()).add(parsed.readAllele));
  }
  const wrap = (p: number): number => templateLength > 0 ? ((p - 1) % templateLength + templateLength) % templateLength + 1 : p;
  const isCall = (base = ""): boolean => /^[ACGT]$/.test(base);
  const seen = new Map<number, Array<[string, string]>>();
  const note = (site: number, read: string, call: string): void => {
    if (options.has(site)) seen.set(site, [...seen.get(site) ?? [], [read, call]]);
  };
  const deleted = new Set<number>();
  for (const read of reads) {
    const r = read.alignment.alignedRead.toUpperCase(), t = read.alignment.alignedTemplate.toUpperCase();
    // Whether the nearest call from column i, stepping over gaps, is Q20.
    const flank = (i: number, step: number): boolean => {
      while (r[i] === "-") i += step;
      return isCall(r[i]);
    };
    let position = read.alignment.templateStart - 1;
    let previous = -1;
    let run = "";
    for (let i = 0; i < t.length; i++) {
      if (t[i] === "-") {
        if (previous >= 0 && r[i] && r[i] !== "-") run += r[i];
        continue;
      }
      const slot = wrap(position++);
      if (/^[ACGT]+$/.test(run) && readErrors.has(`${slot}:->${run}`)) run = "";
      else run = [...run].map((base) => isCall(base) ? base : "?").join("");
      if (previous >= 0 && (/[ACGT]/.test(run) || flank(previous, -1) && flank(i, 1))) note(slot + 0.5, read.name, run);
      previous = i;
      run = "";
      const call = isCall(r[i]) ? r[i] : r[i] === "-" && flank(i, -1) && flank(i, 1) ? "-" : "";
      const at = wrap(position);
      if (!call || (call !== t[i] && readErrors.has(`${at}:${t[i]}>${call}`))) continue;
      if (call === "-" && accepted.has(`${at}:${t[i]}>-`)) deleted.add(at);
      note(at, read.name, call);
    }
  }
  const conflicts = new Map<number, string>();
  const evidenceGaps = new Map<number, string[]>();
  for (const [site, allowed] of options) {
    const position = Math.floor(site);
    if (!sangerPositionInSpan(position, span)) continue;
    const calls = seen.get(site) ?? [];
    const insertion = site > position;
    const location = `${insertion ? "after" : "at"} ${position}`;
    // The result: the commonest Q20 call made only of accepted bases.
    const candidates = calls.map(([, call]) => call).filter((call) => call && allowed.has(call));
    const supported = new Set(candidates);
    const unsupported = [...allowed].filter((allele) => !supported.has(allele));
    if (unsupported.length > 0) {
      evidenceGaps.set(site, unsupported.map((allele) => {
        const change = insertion ? `${allele} insertion` : allele === "-" ? "deletion" : `${allele} substitution`;
        return `${location}: accepted ${change} has no Q20 support`;
      }));
    }
    const count = (call: string): number => candidates.filter((c) => c === call).length;
    const expected = candidates.reduce<string | null>((best, call) => best === null || count(call) > count(best) ? call : best, null);
    // A call below Q20 may stand for any base or none.
    const dissent = calls.find(([, call]) => expected === null ? !call.includes("?")
      : !new RegExp(`^${call.replace(/\?/g, ".?")}$`).test(expected));
    if (dissent) {
      const [name, call] = dissent;
      conflicts.set(site, `${location}: read ${name} calls ${
        call === "-" ? "a deletion" : call.replace(/\?/g, "N") || "no insertion"}`);
    }
  }
  return { conflicts, evidenceGaps, deleted };
}

function confidenceCounts(
  doc: SangerMSADocument,
): Record<SangerAlignmentConfidence, number> {
  const counts: Record<SangerAlignmentConfidence, number> = {
    accepted: 0,
    weak: 0,
    unaligned: 0,
  };
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    counts[alignmentConfidence(read.alignment)]++;
  }
  return counts;
}

function countInformativeAlignmentColumns(
  alignment: SangerRead["alignment"],
): number {
  let count = 0;
  for (let i = 0; i < alignment.alignedRead.length; i++) {
    if (/[ACGT]/i.test(alignment.alignedTemplate[i] ?? "") && /[ACGT]/i.test(alignment.alignedRead[i])) count++;
  }
  return count;
}
