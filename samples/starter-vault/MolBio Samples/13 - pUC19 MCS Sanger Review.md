---
molbio_id: "mbp_sample_puc19_sanger"
molbio-kind: alignment
molbio-operation: sanger-msa
molbio-review-status: open
built_against: "[[pUC19.md]]"
molbio-source-notes:
  - "[[pUC19.md]]"
tags:
  - molbio
  - sanger
  - alignment
  - sample
---

# pUC19 MCS Sanger Review

> [!info] Synthetic demonstration traces
> Both `.ab1` chromatograms (`MolBio Samples/13 - pUC19 M13rev Forward.ab1` and `MolBio Samples/13 - pUC19 lacZa Reverse.ab1`) are deterministically synthesized from [[pUC19.md|pUC19]] (GenBank M77789.2) bases 201..400 (+) and 221..420 (−) to demonstrate chromatogram inspection and alignment over the MCS (233–289). They carry synthetic provenance metadata, render as simulated traces, and are intentionally excluded from measured verification evidence.

```molbio-sanger-msa
blockId: "mbs_sample_puc19_sanger"
template: "pUC19.md"
reads:
  - id: "pUC19_M13rev_fwd"
    file: "MolBio Samples/13 - pUC19 M13rev Forward.ab1"
    name: "pUC19_M13rev_fwd_demo"
  - id: "pUC19_lacZa_rev"
    file: "MolBio Samples/13 - pUC19 lacZa Reverse.ab1"
    name: "pUC19_lacZa_rev_demo"
options:
  showTraces: true
  showFeatures: true
  showTranslation: true
  translationFrame: 3
  autoTrim: true
  qualityThreshold: 20
  autoOrient: true
  showConsensus: true
  showAssembly: true
```

## Next Actions

- Inspect the 2× bidirectional simulated chromatogram coverage spanning bases 221..400 and the complete `MCS` feature (233..289) in reading frame +3 (`lacZ-α`).
- Open the verification review panel to see MolBio withhold verification on simulated traces until measured sequencing reads are aligned.
- Run **MolBio: Analyze: Build Sanger MSA…** with your own `.ab1` or `.abi` sequencing files.
