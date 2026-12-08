import { isAnnotatedCdsFeature, translateFeatureForAction } from './bio';
import type { Plasmid } from './types';

/** Coordinates are offsets into the displayed range; indices count from CDS 5′. */
export interface LinearCdsResidue {
  featureName: string;
  aminoAcid: string;
  index: number;
  strand: 1 | -1;
  frame: string;
  codonOffsets: number[];
}
export interface LinearCdsTrack {
  coverage: Set<number>;
  residues: Map<number, LinearCdsResidue>;
}

/** Reuse the feature action's coding rules, including terminal and internal stops.
 * Nonoverlapping CDSs share a line; overlapping CDSs keep independent lines. */
export function buildLinearCdsTracks(plasmid: Plasmid, rangeStart: number, totalBases: number, wrapping: boolean): LinearCdsTrack[] {
  const tracks: LinearCdsTrack[] = [];
  const offset = (bp: number): number => wrapping
    ? (bp - rangeStart + plasmid.length) % plasmid.length : bp - rangeStart;
  for (const feature of plasmid.features) {
    if (!isAnnotatedCdsFeature(feature) || feature.strand === 0) continue;
    const strand = feature.strand;
    const length = feature.start <= feature.end ? feature.end - feature.start + 1
      : plasmid.length - feature.start + 1 + feature.end;
    const positions = Array.from({length}, (_, i) => {
      const bp = strand === 1 ? feature.start + i : feature.end - i;
      return ((bp - 1 + plasmid.length) % plasmid.length) + 1;
    });
    const coverage = positions.map(offset).filter(o => o >= 0 && o < totalBases);
    if (!coverage.length) continue;
    let track = tracks.find(t => coverage.every(o => !t.coverage.has(o)));
    if (!track) { track = { coverage: new Set(), residues: new Map() }; tracks.push(track); }
    coverage.forEach(o => track.coverage.add(o));
    const translated = translateFeatureForAction(plasmid, feature);
    // Invalid CDSs still own their bases: never fall back to the picker frame.
    // The feature inspector reports the CDS metadata error once.
    if (!translated.ok) continue;
    const skip = translated.appliedRules.codonStart - 1;
    const frame = strand === 1 ? `+${(feature.start + skip - 1) % 3 + 1}`
      : `-${(plasmid.length - feature.end + skip) % 3 + 1}`;
    for (let i = 0; i < translated.protein.length; i++) {
      const codonOffsets = positions.slice(skip + i * 3, skip + i * 3 + 3).map(offset).sort((a,b) => a-b);
      if (codonOffsets.length !== 3 || codonOffsets.some(o => o < 0 || o >= totalBases)) continue;
      track.residues.set(codonOffsets[0], {
        featureName: feature.name, aminoAcid: translated.protein[i], index: i + 1,
        strand, frame, codonOffsets,
      });
    }
  }
  return tracks;
}
