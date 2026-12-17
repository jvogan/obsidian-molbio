/** Restore builder rows with their IDs, file sources, orientation, and layout. */

import type { SangerRead } from "../../plasmid/sanger-msa";
import type { ParsedSequence, SequenceType } from "../../plasmid/msa-builder-parse";

/** Called sequences and quality scores stay in their original orientation. */
export interface ReanchorPreloadItem extends ParsedSequence {
  /** Optional error marker for zero-length / corrupt reads. */
  error?: string;
}

const AB1_PATH_RE = /\.(ab1|abi)$/i;

export function mapDocReadsToPreload(reads: SangerRead[]): ReanchorPreloadItem[] {
  return reads.map((r) => {
    const isAb1 = typeof r.sourcePath === "string" && AB1_PATH_RE.test(r.sourcePath);
    const type: SequenceType = isAb1 ? "AB1" : "FASTA";

    // Inline source needs its original called bases because the serialized
    // layout trim is reapplied when the re-anchored document opens. File-backed
    // reads retain their file identity and are likewise reloaded then trimmed.
    const trimSource = r.trimSource;
    const item: ReanchorPreloadItem = {
      id:          r.id,
      name:        r.name,
      sequence:    trimSource?.sequence ?? r.sequence,
      effectiveSequence: r.sequence,
      quality:     trimSource?.quality ?? r.quality,
      type,
      sourceLabel: r.sourcePath ?? r.name,
      sourceRevision: r.sourceRevision,
      ab1Result: r.trace ?? undefined,
      manualStrand: r.manualStrand ?? null,
      layout: {
        manualOffset: r.manualOffset ?? null,
        showTrace: r.viewState?.showTrace,
        collapsed: r.viewState?.collapsed,
        hidden: r.viewState?.hidden,
        trim: r.viewState?.trim ? { ...r.viewState.trim } : undefined,
      },
    };

    // Retain file sources so another Build can reload the original data.
    if (r.sourcePath && /\.(ab1|abi|fasta|fa|fas)$/i.test(r.sourcePath)) {
      item.vaultFilePath = r.sourcePath;
    }

    if ((trimSource?.sequence ?? r.sequence).length === 0) {
      item.error = "Read has empty sequence (auto-trim removed all bases or source corrupt).";
    }

    return item;
  });
}
