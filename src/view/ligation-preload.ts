import type { App, TFile } from "obsidian";
import { reverseComplement } from "../plasmid/bio";
import { createGoldenGatePreparedDigestProvenance, releaseGoldenGateLinearPart } from "../plasmid/golden-gate";
import type { DigestFragment, DigestEndDetail } from "../plasmid/digest";
import type { Plasmid } from "../plasmid/types";
import type { LigationModalOptions, PreloadedFragment } from "./ligation-modal";
import type { VaultRevision } from "../vault-revision";

// One immutable result per live source file. Weak keys retire results when a
// vault/file goes away, and keep two Workbench files' digests independent.
const lastDigests = new WeakMap<TFile, PreloadedFragment[]>();

/** Keep the actual digest, including methylation-dependent ends and annotations. */
export function rememberDigestForLigation(
  file: TFile,
  fragments: readonly PreloadedFragment[],
): void {
  const source = fragments[0]?.sourceSnapshot;
  if (!source || source.path !== file.path || fragments.length < 2
    || fragments.some((fragment) => !fragment.sequence || !fragment.digestEnzymes?.length
      || fragment.sourceSnapshot !== source)) {
    lastDigests.delete(file);
    return;
  }
  // Every fragment is in the same parent's frame. Copy its annotations once,
  // rather than once per cut when a bulk digest produces hundreds of pieces.
  const features = fragments[0].features?.map((feature) => ({ ...feature }));
  lastDigests.set(file, fragments.map((fragment) => ({
    ...fragment,
    digestEnzymes: [...fragment.digestEnzymes!],
    features,
  })));
}

/** The caller supplies the full-note revision read at the click, not the painted snapshot. */
export function lastDigestLigationOptions(file: TFile, revision: VaultRevision): LigationModalOptions {
  const fragments = lastDigests.get(file);
  const source = fragments?.[0]?.sourceSnapshot;
  // Never assign an old digest's bases the revision of a newer note.
  if (!source || source.path !== file.path || source.revision !== revision) {
    return { activePlasmidPath: file.path };
  }
  return { activePlasmidPath: file.path, workbenchDigest: fragments };
}

/**
 * Turn a preloaded fragment (from Digest, PCR, or another workflow) into the
 * fragment and source-plasmid pair that `ligate()` expects.
 *
 * Digest handoffs carry the parent's coordinates, end chemistry, and
 * features. The synthetic plasmid then stands in for the parent: it has the
 * parent's length and topology, so fragments and features that cross the
 * origin of a circular parent (`parentStart > parentEnd`) stay valid and
 * `remapFeatures` can carry annotations into the construct. It omits
 * `sequence` because only the fragment bases are known; `ligate()` reads
 * `fragment.sequence`, never `plasmid.sequence`.
 *
 * Without parent metadata (PCR products) the fragment is its own linear
 * source: blunt ends, no features, bounds [1, sequence length].
 */
export function preloadedFragmentToLigationInput(pf: PreloadedFragment): [DigestFragment, Plasmid] {
  const seq = pf.sequence.replace(/\s+/g, "").toUpperCase();
  const hasParentCoords =
    pf.parentPlasmidLength != null ||
    pf.parentStart != null ||
    pf.parentEnd != null;
  const parentLength = pf.parentPlasmidLength ?? seq.length;
  const fragStart = pf.parentStart ?? 1;
  const fragEnd = pf.parentEnd ?? seq.length;
  const frag: DigestFragment = {
    sequence: seq,
    length: seq.length,
    start: fragStart,
    end: fragEnd,
    topology: "linear",
    endEnzymes: pf.endEnzymes ?? { fivePrime: null, threePrime: null },
    endDetails: pf.endDetails ?? { fivePrime: null, threePrime: null },
  };
  // A fragment that wraps the origin can only come from a circular parent.
  const parentTopology: Plasmid["topology"] = hasParentCoords
    ? pf.parentTopology ?? (fragStart > fragEnd ? "circular" : "linear")
    : "linear";
  const plasmid: Plasmid = {
    name: pf.name,
    length: parentLength,
    topology: parentTopology,
    features: pf.features ?? [],
    // Digest coordinates describe the parent; retain its joins so ligate()
    // can refuse. PCR preloads describe a new product without parent coords.
    ...(hasParentCoords && pf.sourceSnapshot?.plasmid.multipart ? { multipart: pf.sourceSnapshot.plasmid.multipart } : {}),
    ...(hasParentCoords ? {} : { sequence: seq }),
  };
  return [frag, plasmid];
}


const HANDOFF_ENZYMES = ["BsaI", "BsmBI", "Esp3I", "BbsI", "SapI"];

export function goldenGateDigestInsert(fragment: DigestFragment, source: string) {
  const { fivePrime: left, threePrime: right } = fragment.endDetails;
  if (!fragment.sequence || !left || !right || !source || left.overhangLength !== right.overhangLength) return null;
  const seam = (end: DigestEndDetail) => {
    if (!HANDOFF_ENZYMES.includes(end.enzyme) || end.overhangKind !== "5prime" || !end.overhangSequence
      || end.coincidentDetails?.some(other => other.bottomCutPosition !== end.bottomCutPosition)) return null;
    // The digest reports the protruding strand. The planner compares both seams on the top strand.
    let top = "";
    for (let i = 0; i < end.overhangLength; i++) top += source[(end.overhangStartPosition - 1 + i) % source.length].toUpperCase();
    return top === end.overhangSequence || top === reverseComplement(end.overhangSequence) ? top : null;
  };
  const fivePrime = seam(left);
  const threePrime = seam(right);
  if (!fivePrime || !threePrime || !fragment.sequence.startsWith(fivePrime)) return null;
  return { enzymeName: left.enzyme, rangeStart: fragment.start, rangeEnd: fragment.end, fivePrime, threePrime };
}

export function goldenGatePcrInsert(sequence: string) {
  for (const enzymeName of HANDOFF_ENZYMES) {
    const release = releaseGoldenGateLinearPart(sequence, enzymeName);
    if (release) return { enzymeName, fivePrime: release.fivePrimeOverhang, threePrime: release.threePrimeOverhang };
  }
  return { enzymeName: "BsaI", fivePrime: "", threePrime: "" };
}

/** Seed the wizard with a vault-backed part and its observed ends. */
export function openGoldenGateInsert(app: App, { GoldenGateModal }: typeof import("./golden-gate-modal"), path: string,
  insert: { enzymeName: string; rangeStart?: number; rangeEnd?: number; fivePrime: string; threePrime: string },
  digest?: { sequence: string; sourceRevision: VaultRevision }): void {
  const { enzymeName, ...part } = insert;
  if (!HANDOFF_ENZYMES.includes(enzymeName)) throw new Error(`Golden Gate does not support ${enzymeName} handoffs.`);
  const empty = { source: "", customName: "", customSeq: "", fivePrime: "", threePrime: "", rangeStart: 0, rangeEnd: 0 };
  const preparedDigest = digest && { ...createGoldenGatePreparedDigestProvenance(digest.sequence, enzymeName, part), sourceRevision: digest.sourceRevision };
  new GoldenGateModal(app, { resumeEdited: false, resumeDraft: { version: 1, enzymeName, braidMode: false,
    entries: [empty, { ...empty, ...part, source: `vault:${path}`, preparedDigest }] } }).open();
}
