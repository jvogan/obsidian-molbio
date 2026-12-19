---
molbio_id: "mbp_sample_fp_msa"
molbio-kind: alignment
molbio-operation: msa
molbio-review-status: open
molbio-alphabet: protein
molbio-sequence-count: 5
molbio-alignment-columns: 244
molbio-source-notes:
  - "[[MolBio Samples/05 - GFP Protein.md]]"
tags:
  - molbio
  - msa
  - protein
  - sample
---

# Fluorescent Protein MSA

Multiple sequence alignment of five public fluorescent proteins spanning *Aequorea victoria* GFP spectral variants and the *Discosoma* coral outgroup mCherry, linked to [[MolBio Samples/05 - GFP Protein.md|05 - GFP Protein]]:

- `wtGFP` — wild-type *Aequorea victoria* GFP (UniProt `P42212`, 238 aa, chromophore tripeptide `SYG`, motif `FSYG`)
- `EGFP` — enhanced GFP (NCBI `AAB02574.1`, 239 aa, `+Val1a`, `F64L`, `S65T` → chromophore `TYG`, motif `LTYG`)
- `ECFP` — enhanced cyan FP (NCBI `AAX29988.1`, 239 aa, `F64L`, `S65T`, `Y66W` → chromophore `TWG`, motif `LTWG`)
- `EYFP` — enhanced yellow FP (NCBI `BDF92686.1`, 239 aa, `S65G`, `V68L`, `S72A`, `T203Y` → chromophore `GYG`, motif `FGYG`)
- `mCherry` — monomeric red FP (NCBI `AAV52164.1`, 236 aa, coral outgroup, chromophore tripeptide `MYG`, motif `FMYG`)

The chromophore-forming tripeptide (`SYG`/`TYG`/`TWG`/`GYG`/`MYG`) aligns at columns 71–73 across all five sequences, preceded by position 64 (including `F64L`) at column 70.

```molbio-msa
title: "Fluorescent Protein MSA"
alphabet: "protein"
newick: "(((EYFP:0.0126,wtGFP:0.0126):0.0010,(ECFP:0.0084,EGFP:0.0084):0.0052):0.3389,mCherry:0.3525):0.0000;"
treeMetadata:
  kind: "guide"
  method: "UPGMA"
  source: "guide"
  distanceMetric: "pairwise-alignment-identity"
  warnings: []
alignedFasta: |
  >wtGFP
  M-SKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTFSYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITHGMDELYK
  >EGFP
  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK
  >ECFP
  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTLTWGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYISHNVYITADKQKNGIKANFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK
  >EYFP
  MVSKGEE----LFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICT-TGKLPVPWPTLVTTFGYGLQCFARYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSYQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK
  >mCherry
  MVSKGEEDNMAIIKEFMRFKVHMEGSVNGHEFEIEGEGEGRPYEGTQTAKLKVTKGGPLPFAWDILSPQFMYGSKAYVKHP--ADIPDYLKLSFPEGFKWERVMNFEDGGVVTVTQDSSLQDGEFIYKVKLRGTNFPSDGPVMQKKTMGWEASSERMYPED---GALKGEIKQRLKLKDG--GHYDAEVKTTYKAKKPVQLP-GAYNVNIKLDITSHNEDYTIVEQYERAEGRHSTGGMDELYK
```

## Derived Column-Distance Tree

Ungapped aligned-column p-distance UPGMA tree on the same five leaves. Run **MolBio: Analyze: Compare MSA trees…** to compare this tree with the pairwise-alignment guide tree above.

```newick
((((wtGFP:0.0084,EGFP:0.0084):0.0031,EYFP:0.0115):0.0031,ECFP:0.0146):0.3378,mCherry:0.3525):0.0000;
```

## Next Actions

- Open this alignment at full width to inspect ClustalX coloring, protein sequence logo, and identity matrix.
- Run **MolBio: Analyze: Compare MSA trees…** to compare the guide tree against the column-distance tree above.
- Run **MolBio: MSA: Align sequences…** with your own protein or DNA sequences.
