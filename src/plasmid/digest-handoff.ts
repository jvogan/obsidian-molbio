/**
 * Pure review helpers for handing digest fragments into cloning workflows.
 *
 * These helpers deliberately assess candidates without choosing one. Fragment
 * length is not evidence that a fragment is a backbone or insert, and even a
 * strong coordinate match still requires an operator to assign the biological
 * role before the next workflow opens.
 */

import type { DigestEndDetail, DigestFragment } from "./digest";
import { ligate, validateLigationSource } from "./ligate";
import type { Plasmid, Topology } from "./types";
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "../vault-revision";
import { canonicalJson } from "../molbio-audit-ledger";
import { clipFeaturesToDigestFragment, saveFragmentFeatureEvidence, restoreFragmentFeatureEvidence, type SavedFragmentFeatureEvidence } from "./fragment-features";
import { sanitizeRetainedGenBankTranslations } from "./genbank-qualifiers";

/** End chemistry belongs to these exact saved bases, not to a later digest. */
export interface SavedDigestFragmentRecord {
  version: 1;
  source: { path: string; revision: VaultRevision; id?: string };
  enzymes: string[];
  sourceLength: number;
  sourceTopology: Topology;
  start: number;
  end: number;
  length: number;
  topology: Topology;
  endEnzymes: DigestFragment["endEnzymes"];
  endDetails: DigestFragment["endDetails"];
  sequenceRevision: VaultRevision;
  evidenceRevision: VaultRevision;
  featureEvidence?: SavedFragmentFeatureEvidence[];
}

export function savedDigestFragmentRecord(
  fragment: DigestFragment,
  source: SavedDigestFragmentRecord["source"],
  parent: Pick<Plasmid, "length" | "topology"> & Partial<Pick<Plasmid, "features" | "sequence">>,
  enzymes: readonly string[],
): SavedDigestFragmentRecord {
  if (!fragment.sequence) throw new Error("Add sequence before saving a digest fragment.");
  const features = parent.features && clipFeaturesToDigestFragment(parent.features, fragment,
    parent.length, `${source.path}:${source.revision}`, { ...parent, name: "source", features: parent.features });
  const featureEvidence = features && saveFragmentFeatureEvidence(sanitizeRetainedGenBankTranslations({
    name: "fragment", length: fragment.length, topology: fragment.topology,
    sequence: fragment.sequence, features,
  }).features);
  const evidence = {
    version: 1 as const, source, enzymes: [...enzymes],
    sourceLength: parent.length, sourceTopology: parent.topology,
    start: fragment.start, end: fragment.end, length: fragment.length, topology: fragment.topology,
    endEnzymes: fragment.endEnzymes, endDetails: fragment.endDetails,
    sequenceRevision: computeVaultRevision(fragment.sequence.toUpperCase()),
    ...(featureEvidence?.length ? { featureEvidence } : {}),
  };
  return { ...evidence, evidenceRevision: computeVaultRevision(canonicalJson(evidence)) };
}

/** Historical provenance stays historical; the saved note is the live source. */
export function readSavedDigestFragment(value: unknown, plasmid: Plasmid): {
  record: SavedDigestFragmentRecord; fragment: DigestFragment; sourcePlasmid: Plasmid;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("This note has no saved digest ends; save a new fragment from Digest.");
  }
  const record = value as SavedDigestFragmentRecord;
  const { evidenceRevision, ...evidence } = record;
  if (record.version !== 1 || typeof record.source?.path !== "string" || !record.source.path.trim()
    || !isVaultRevision(record.source.revision)
    || (record.sourceTopology !== "linear" && record.sourceTopology !== "circular")
    || !Array.isArray(record.enzymes) || !record.enzymes.length
    || !record.enzymes.every((enzyme) => typeof enzyme === "string" && enzyme.length > 0)
    || !record.endEnzymes || !record.endDetails
    || (record.featureEvidence !== undefined && (!Array.isArray(record.featureEvidence)
      || record.featureEvidence.some(row => !row || typeof row.featureRevision !== "string" || !row.evidence
        || typeof row.evidence.key !== "string"
        || !row.evidence.key.startsWith(`${record.source.path}:${record.source.revision}:feature-`))))
    || !isVaultRevision(evidenceRevision)
    || computeVaultRevision(canonicalJson(evidence)) !== evidenceRevision) {
    throw new Error("The saved digest ends are incomplete or changed; save a new fragment from Digest.");
  }
  if (!plasmid.sequence || plasmid.length !== record.length
    || plasmid.sequence.length !== record.length || plasmid.topology !== record.topology
    || computeVaultRevision(plasmid.sequence.toUpperCase()) !== record.sequenceRevision) {
    throw new Error("The fragment bases or topology changed and no longer match the recorded ends; save a new fragment from Digest.");
  }
  if (record.topology !== "linear") throw new Error("This saved molecule is circular; digest it to create ligatable ends.");
  const span = segmentLength(splitCoordinateRange(record, record.sourceLength, record.sourceTopology));
  if (span !== record.length) throw new Error("The saved fragment range does not match its length; save a new fragment from Digest.");
  const fragment: DigestFragment = {
    start: record.start, end: record.end, length: plasmid.length, topology: "linear",
    sequence: plasmid.sequence, endEnzymes: record.endEnzymes, endDetails: record.endDetails,
  };
  // Retain the reviewed cut coordinate frame for opposite-strand rebuilding.
  // The annotations still come from the saved note, translated from its local
  // coordinates. No current or historical parent DNA is invented here.
  const parentPosition = (position: number): number => (record.start + position - 2) % record.sourceLength + 1;
  const sourcePlasmid: Plasmid = { ...plasmid, sequence: undefined,
    length: record.sourceLength, topology: record.sourceTopology,
    features: restoreFragmentFeatureEvidence(plasmid.features, record.featureEvidence ?? []).map((feature) => ({ ...feature,
      start: parentPosition(feature.start), end: parentPosition(feature.end) })),
  };
  const reason = validateLigationSource("backbone", sourcePlasmid, fragment);
  if (reason) throw new Error(reason);
  return { record, fragment, sourcePlasmid };
}

/** Public copies carry only the validated fragment schema, never arbitrary
 * hidden metadata. Rebinding a portable source path also reseals its evidence. */
export function portableSavedDigestFragmentRecord(record: SavedDigestFragmentRecord, path: string): SavedDigestFragmentRecord {
  const pick = <T extends object>(value: T, keys: readonly (keyof T)[]): T =>
    Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => {
      if (value[key] !== null && typeof value[key] === "object") throw new Error("Invalid saved fragment field.");
      return [key, value[key]];
    })) as T;
  const end = (detail: DigestEndDetail | null): DigestEndDetail | null => detail && ({
    ...pick(detail, ["enzyme", "recognition", "topCutPosition", "bottomCutPosition", "overhangStartPosition",
      "overhangEndPosition", "overhangLength", "overhangKind", "overhangSequence", "topStrandOverhang", "typeIIs"]),
    ...(detail.coincidentDetails ? { coincidentDetails: detail.coincidentDetails.map(item => end(item)!) } : {}),
  });
  const featureEvidence = record.featureEvidence?.map(row => ({ featureRevision: row.featureRevision, evidence: {
    ...pick(row.evidence, ["parentLength", "offset", "bases", "name", "notes"]),
    key: `${path}:${record.source.revision}${row.evidence.key.slice(`${record.source.path}:${record.source.revision}`.length)}`,
    original: pick(row.evidence.original, ["id", "name", "start", "end", "strand", "type", "color", "shape", "uniprot", "source", "notes"]),
  } }));
  const evidence = { ...pick(record, ["version", "sourceLength", "sourceTopology", "start", "end", "length", "topology", "sequenceRevision"]),
    enzymes: [...record.enzymes],
    source: { path, revision: record.source.revision },
    endEnzymes: pick(record.endEnzymes, ["fivePrime", "threePrime"]),
    endDetails: { fivePrime: end(record.endDetails.fivePrime), threePrime: end(record.endDetails.threePrime) },
    ...(featureEvidence?.length ? { featureEvidence } : {}),
  };
  return { ...evidence, evidenceRevision: computeVaultRevision(canonicalJson(evidence)) };
}

export interface DigestCoordinateRange {
  start: number;
  end: number;
}

export type DigestLigationPairStatus = "compatible" | "review" | "incompatible";

export interface DigestLigationPairAssessment {
  status: DigestLigationPairStatus;
  canContinue: boolean;
  summary: string;
  reasons: string[];
}

export interface DigestReleaseCandidateAssessment {
  fragmentKey: string;
  coverageBp: number;
  coveragePercent: number;
  extraBp: number;
  hasExpectedFivePrimeEnd: boolean;
  hasExpectedThreePrimeEnd: boolean;
  hasBothExpectedTypeIIsEnds: boolean;
  status: "likely" | "full-coverage" | "partial" | "outside-target";
  rationale: string;
}

export interface DigestReleaseAssessment {
  targetLength: number | null;
  likelyFragmentKey: string | null;
  targetSplitByDigest: boolean;
  candidates: DigestReleaseCandidateAssessment[];
  message: string;
}

export interface AssessDigestReleaseCandidatesOptions {
  parentLength: number;
  topology: Topology;
  targetRange?: DigestCoordinateRange;
  expectedEnzyme: string;
}

/** Stable identity for one fragment within a digest result. */
export function digestFragmentKey(fragment: DigestFragment): string {
  const fivePrime = fragment.endEnzymes.fivePrime ?? "blunt";
  const threePrime = fragment.endEnzymes.threePrime ?? "blunt";
  return [
    fragment.start,
    fragment.end,
    fragment.length,
    fragment.topology,
    fivePrime,
    threePrime,
  ].join(":");
}

/**
 * Check the selected backbone/insert ordering using the same ligation engine
 * that creates the downstream construct. This reports chemistry; it does not
 * infer or swap biological roles.
 */
export function assessDigestLigationPair(
  backbone: DigestFragment,
  insert: DigestFragment,
  sourcePlasmid: Plasmid,
): DigestLigationPairAssessment {
  if (digestFragmentKey(backbone) === digestFragmentKey(insert)) {
    return {
      status: "incompatible",
      canContinue: false,
      summary: "Backbone and insert must be different digest fragments.",
      reasons: ["Assign a different fragment to one of the two roles."],
    };
  }
  if (!backbone.sequence || !insert.sequence) {
    return {
      status: "incompatible",
      canContinue: false,
      summary: "Both selected fragments need sequence data.",
      reasons: ["Add sequence to the source plasmid before opening Ligation."],
    };
  }

  const result = ligate({
    backbone,
    insert,
    backbonePlasmid: sourcePlasmid,
    insertPlasmid: sourcePlasmid,
    outputName: "_digest_handoff_preview",
  });
  const reasons = result.problems.map((problem) =>
    problem.hint ? `${problem.message} ${problem.hint}` : problem.message
  );

  if (!result.ok) {
    return {
      status: "incompatible",
      canContinue: false,
      summary: "The selected fragment ends are not compatible in this orientation.",
      reasons: reasons.length > 0 ? reasons : [result.error ?? "Review the selected fragment ends."],
    };
  }
  if (reasons.length > 0) {
    return {
      status: "review",
      canContinue: true,
      summary: "The ends can ligate, with a cloning risk to review.",
      reasons,
    };
  }
  return {
    status: "compatible",
    canContinue: true,
    summary: "Ends match.",
    reasons: [],
  };
}

/**
 * Compare digest fragments with an explicitly declared source coordinate
 * range. A `likelyFragmentKey` is returned only for one unique fragment that
 * covers the complete target and has the expected Type IIS enzyme at both
 * ends. The caller must still leave selection empty.
 */
export function assessDigestReleaseCandidates(
  fragments: readonly DigestFragment[],
  options: AssessDigestReleaseCandidatesOptions,
): DigestReleaseAssessment {
  const { parentLength, topology, targetRange, expectedEnzyme } = options;
  if (!targetRange) {
    return {
      targetLength: null,
      likelyFragmentKey: null,
      targetSplitByDigest: false,
      candidates: fragments.map((fragment) => {
        const hasExpectedFivePrimeEnd =
          endHasExpectedTypeIIs(fragment.endDetails.fivePrime, expectedEnzyme);
        const hasExpectedThreePrimeEnd =
          endHasExpectedTypeIIs(fragment.endDetails.threePrime, expectedEnzyme);
        return {
          fragmentKey: digestFragmentKey(fragment),
          coverageBp: 0,
          coveragePercent: 0,
          extraBp: fragment.length,
          hasExpectedFivePrimeEnd,
          hasExpectedThreePrimeEnd,
          hasBothExpectedTypeIIsEnds: hasExpectedFivePrimeEnd && hasExpectedThreePrimeEnd,
          status: "outside-target",
          rationale: "No source coordinate range was supplied, so this fragment is not ranked.",
        };
      }),
      message: "No source coordinate range was supplied; release fragments are not ranked.",
    };
  }

  const targetSegments = splitCoordinateRange(targetRange, parentLength, topology);
  const targetLength = segmentLength(targetSegments);
  const candidates = fragments.map((fragment): DigestReleaseCandidateAssessment => {
    const fragmentSegments = splitCoordinateRange(
      { start: fragment.start, end: fragment.end },
      parentLength,
      fragment.start > fragment.end ? "circular" : topology,
    );
    const coverageBp = overlapLength(targetSegments, fragmentSegments);
    const coveragePercent = targetLength > 0 ? (coverageBp / targetLength) * 100 : 0;
    const hasExpectedFivePrimeEnd = endHasExpectedTypeIIs(fragment.endDetails.fivePrime, expectedEnzyme);
    const hasExpectedThreePrimeEnd = endHasExpectedTypeIIs(fragment.endDetails.threePrime, expectedEnzyme);
    const hasBothExpectedTypeIIsEnds = hasExpectedFivePrimeEnd && hasExpectedThreePrimeEnd;
    const fullCoverage = coverageBp === targetLength;
    const extraBp = Math.max(0, fragment.length - coverageBp);

    let status: DigestReleaseCandidateAssessment["status"];
    if (fullCoverage && hasBothExpectedTypeIIsEnds) status = "likely";
    else if (fullCoverage) status = "full-coverage";
    else if (coverageBp > 0) status = "partial";
    else status = "outside-target";

    const coverageText = fullCoverage
      ? "covers 100% of the declared source range"
      : coverageBp > 0
        ? `covers ${formatPercent(coveragePercent)} of the declared source range`
        : "does not overlap the declared source range";
    const endText = hasBothExpectedTypeIIsEnds
      ? `both ends are ${expectedEnzyme} Type IIS cuts`
      : `expected ${expectedEnzyme} Type IIS cuts are not present at both ends`;
    const flankText = extraBp > 0 ? `; ${extraBp.toLocaleString()} additional bp` : "";

    return {
      fragmentKey: digestFragmentKey(fragment),
      coverageBp,
      coveragePercent,
      extraBp,
      hasExpectedFivePrimeEnd,
      hasExpectedThreePrimeEnd,
      hasBothExpectedTypeIIsEnds,
      status,
      rationale: `${coverageText}; ${endText}${flankText}.`,
    };
  });

  const strictMatches = candidates.filter((candidate) => candidate.status === "likely");
  const likelyFragmentKey = strictMatches.length === 1 ? strictMatches[0].fragmentKey : null;
  const overlappingCandidates = candidates.filter((candidate) => candidate.coverageBp > 0);
  const targetSplitByDigest =
    candidates.every((candidate) => candidate.coverageBp < targetLength)
    && overlappingCandidates.length > 1;

  let message: string;
  if (likelyFragmentKey) {
    message = "One fragment is a strong coordinate-and-cut match. Review it before assigning a role.";
  } else if (strictMatches.length > 1) {
    message = "Multiple fragments satisfy the release checks; none is ranked above the others.";
  } else if (targetSplitByDigest) {
    message = "The selected digest cuts inside the declared source range, splitting it across fragments.";
  } else {
    message = "No fragment satisfies both the coordinate and Type IIS end checks.";
  }

  return {
    targetLength,
    likelyFragmentKey,
    targetSplitByDigest,
    candidates,
    message,
  };
}

type CoordinateSegment = { start: number; end: number };

function splitCoordinateRange(
  range: DigestCoordinateRange,
  parentLength: number,
  topology: Topology,
): CoordinateSegment[] {
  if (!Number.isInteger(parentLength) || parentLength < 1) {
    throw new Error("Parent length must be a positive integer.");
  }
  if (
    !Number.isInteger(range.start)
    || !Number.isInteger(range.end)
    || range.start < 1
    || range.end < 1
    || range.start > parentLength
    || range.end > parentLength
  ) {
    throw new Error(`Coordinate range must stay within 1..${parentLength}.`);
  }
  if (range.start <= range.end) return [{ start: range.start, end: range.end }];
  if (topology !== "circular") {
    throw new Error("A linear coordinate range cannot wrap the origin.");
  }
  return [
    { start: range.start, end: parentLength },
    { start: 1, end: range.end },
  ];
}

function segmentLength(segments: readonly CoordinateSegment[]): number {
  return segments.reduce((sum, segment) => sum + segment.end - segment.start + 1, 0);
}

function overlapLength(
  left: readonly CoordinateSegment[],
  right: readonly CoordinateSegment[],
): number {
  let total = 0;
  for (const a of left) {
    for (const b of right) {
      total += Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start) + 1);
    }
  }
  return total;
}

function endHasExpectedTypeIIs(
  detail: DigestEndDetail | null | undefined,
  expectedEnzyme: string,
): boolean {
  if (!detail) return false;
  const expected = expectedEnzyme.trim().toLowerCase();
  const details = detail.coincidentDetails?.length ? detail.coincidentDetails : [detail];
  return details.some((candidate) =>
    candidate.typeIIs && candidate.enzyme.trim().toLowerCase() === expected
  );
}

function formatPercent(value: number): string {
  if (value >= 99.95) return "100%";
  if (value >= 10) return `${value.toFixed(0)}%`;
  return `${value.toFixed(1)}%`;
}
