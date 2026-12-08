/** Saved annotations from the built-in entries corrected by SCI1 (fb3a2577).
 * Fingerprints preserve the old name/type/DNA identity without shipping a
 * second DNA library. Merely sharing a gene name is never evidence.
 */
import type { Feature, Plasmid } from "./types";
import type { LibraryFeature } from "./feature-library";
// @ts-expect-error TS5097 -- direct Node tests use explicit TypeScript paths.
import { autoAnnotateLibraryKey, autoAnnotateFeatureFromHit, calculateAutoAnnotateIoU } from "./auto-annotate-apply.ts";
// @ts-expect-error TS5097 -- direct Node tests use explicit TypeScript paths.
import { featureSequence } from "./bio.ts";
// @ts-expect-error TS5097 -- direct Node tests use explicit TypeScript paths.
import { scanForFeaturesCore } from "./feature-library-scan.ts";

const OLD_ENTRIES: ReadonlyArray<readonly [name: string, key: string, currentName?: string, emittedKey?: string]> = [
  // The old fuzzy scan saved pET-28a(+) Addgene #2565 at 4026..4810;
  // those 785 bp differ from the broken 817 nt library reference.
  ["KanR (aph(3')-Ia)", "54850a5063c77d44", undefined, "38ceb486fc1ced8a"],
  ["6xHis tag", "4857877f25ec6433"],
  ["FLAG tag", "91e9d9287691afdc"],
  ["HA tag", "6c3b373d21aace11"],
  ["GFP (wild-type)", "61e7fc570e351893"],
  ["mCherry", "898ad8b2ff8ca4ae"],
  ["EYFP", "6638c9ea0d08e23e"],
  ["ECFP", "0a5b477984e9f2bd"],
  ["mTagBFP2", "51482cd8e2c38c4c"],
  ["mScarlet", "19f20337e1f4a80b"],
  ["mRuby2", "fc230939aa41487d"],
  ["dTomato", "b879ecad77843c89"],
  ["mVenus", "52206e9519a923e1"],
  ["mCerulean3", "89d46bf3dd2f00df"],
  ["BFP", "6fbb8940db954384"],
  ["MBP tag (N-term)", "9621c944ebd0cf88"],
  ["GST tag (N-term)", "b49c514ca6fb4f08"],
  ["SUMO tag (N-term)", "952cc3c8d252fc24"],
  ["V5 tag", "f9b2f28e89ba544a"],
  ["c-Myc tag", "64388d4bd2c4c96f"],
  ["AviTag", "d00a9514204b80d8"],
  ["Strep-tag II", "deb77138cbefe9e4"],
  ["HaloTag (N-term)", "7444dd438e06993f"],
  ["HygR (hph)", "e4d731dd2a8a21f1"],
  ["PuroR (pac)", "1b6542d02b6a4224"],
  ["BlastR (bsr)", "b93eb715e68c2331", "BlastR (bsd)"],
  ["ZeoR (Sh ble)", "ae35e18fd1be0a4b"],
  ["NeoR (neo/aph)", "f0f95cd872bb94bc"],
  ["URA3 (yeast)", "5524518fc910cd7b"],
  ["TetA (Tn10)", "89c2453f7e7db4a3"],
  ["T7 tag", "0fb576788ca39cb4"],
  ["S tag", "d4dec9619ef1e8cd"],
  ["M13 fwd (-20)", "f599aeab18b2cec7"],
];

export interface LibraryAnnotationUpdate {
  yamlIndex: number;
  featureId?: string;
  libraryName: string;
  currentName: string;
  evidence: "library-key" | "provenance" | "signature";
  message: string;
}

export function findLibraryAnnotationUpdates(plasmid: Plasmid): LibraryAnnotationUpdate[] {
  return plasmid.features.flatMap((feature, yamlIndex) => {
    const notes = feature.notes ?? "";
    const key = notes.match(/^auto-annotate-library-key:([a-f0-9]{16})$/m)?.[1];
    const provenance = feature.source === "built-in" || /^auto-annotate:built-in$/m.test(notes);
    const name = feature.name.replace(/ \(\d+(?:\.\d+)?% identity\)$/, "");
    // Provenance identifies a library, not the feature's current identity.
    // An edited name, type, span, strand or coding qualifier retires repair.
    if ((feature.type !== "CDS" && !(name === "M13 fwd (-20)" && feature.type === "primer_bind")) || /^\[GenBank (?:qualifier|coding context): /m.test(notes)) return [];
    const bases = featureSequence(plasmid, feature);
    if (!bases) return [];
    const entry = OLD_ENTRIES.find((entry) => {
      if (name !== entry[0]) return false;
      const signature = autoAnnotateLibraryKey({ name, type: feature.type, sequence: bases });
      return signature === entry[1] || signature === entry[3];
    });
    if (!entry) return [];
    const evidence = key === entry[1] ? "library-key" : provenance ? "provenance" : "signature";
    const label = entry[0].startsWith("KanR") ? "KanR" : entry[0];
    return [{
      yamlIndex, ...(feature.id ? { featureId: feature.id } : {}),
      libraryName: entry[0], currentName: entry[2] ?? entry[0], evidence,
      message: label === "M13 fwd (-20)"
        ? "This M13 forward annotation uses an earlier primer signature. Re-annotate?"
        : label === "KanR"
        ? "This KanR annotation contains internal stop codons. Re-annotate?"
        : `This ${label} annotation does not match the current built-in library. Re-annotate?`,
    }];
  });
}

/** Exact, local matches only: never move an old feature to a different copy
 * elsewhere in the note, and never promote a fuzzy match to a complete CDS. */
export function replacementForLibraryAnnotation(
  plasmid: Plasmid, yamlIndex: number, library: readonly LibraryFeature[],
): Feature {
  const update = findLibraryAnnotationUpdates(plasmid).find((update) => update.yamlIndex === yamlIndex);
  if (!update) throw new Error("This feature no longer needs a library update; refresh the note.");
  const before = plasmid.features[yamlIndex];
  const entry = library.find((entry) => entry.name === update.currentName);
  if (!entry) throw new Error("The current library entry is unavailable; update MolBio and try again.");
  if (!plasmid.sequence) throw new Error("This note has no sequence; add its bases before re-annotating.");
  const hits = plasmid.sequence ? scanForFeaturesCore(plasmid.sequence, plasmid.topology, [entry]).filter((hit) =>
    hit.strand === before.strand && calculateAutoAnnotateIoU(before, hit, plasmid) > 0.5) : [];
  if (hits.length > 1) throw new Error("More than one replacement matches this region; review the feature manually.");
  if (!hits.length && entry.type === "CDS") {
    throw new Error("The corrected CDS does not match this region exactly; review the sequence before re-annotating.");
  }
  const replacement = hits[0] ? autoAnnotateFeatureFromHit(hits[0], plasmid, "built-in") : {
    ...before, type: "misc_feature",
    notes: "Existing annotation kept as misc_feature; the current library signature does not match this region exactly.",
  };
  // Keep scientist-written notes and display overrides. Coding qualifiers from
  // the obsolete coordinates must not override the corrected CDS's rules.
  const retainedNotes = (before.notes ?? "").split(/\r?\n/).filter((line) =>
    !/^auto-annotate(?::|-)/.test(line) && !/^Variant: /.test(line)
    && !/^\[GenBank coding context: /.test(line)
    && !/^\[GenBank qualifier: \["(?:codon_start|transl_table|translation)"/.test(line)).join("\n").trim();
  return {
    ...before, ...replacement, id: before.id, color: before.color, shape: before.shape, source: "built-in",
    notes: [retainedNotes, replacement.notes, "Re-annotated from the built-in library."].filter(Boolean).join("\n"),
  };
}
