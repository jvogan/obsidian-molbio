---
type: protein
molbio-kind: protein
import_source: MolBio translation
molbio-operation: translate
molbio-derived-from: "[[MolBio Samples/04 - GFP Coding Fragment.md]]"
molbio-verification-status: unverified
molbio-review-status: open
source_plasmid: "GFP coding fragment"
molbio-source-note: "[[MolBio Samples/04 - GFP Coding Fragment.md]]"
source_note: "[[MolBio Samples/04 - GFP Coding Fragment.md]]"
molbio-parent-notes:
  - "[[MolBio Samples/04 - GFP Coding Fragment.md]]"
source_feature_id: "mbf_sample_gfp_cds"
source_feature_name: "EGFP CDS"
source_range: "13..732"
source_strand: 1
created: 2026-10-18
molbio_id: "mbp_sample_gfp_protein"
tags:
  - protein
  - molbio
length: 239
---

# EGFP protein sample

Translated from [[MolBio Samples/04 - GFP Coding Fragment.md|04 - GFP Coding Fragment]] 13..732 (sample CDS translation).
Source feature: EGFP CDS (CDS).
Ends at a stop codon (codon 240); no internal stops.

## Next Actions

- Review the source feature bounds and translation frame.
- Add or confirm a UniProt accession before structure lookup.
- Save independent verification evidence before treating this as confirmed.

## Review

- Source plasmid: GFP coding fragment
- Source range: 13..732 (sample CDS translation)
- Protein length: 239 aa (stop codon not counted)
- Translation warning: Ends at a stop codon (codon 240); no internal stops.

## Annotation

Bundled protein sample for Notebook and translation review. EGFP CDS from pEGFP-N1, GenBank U55762.1 bases 679..1398 (protein AAB02574.1). UniProt has no entry for EGFP itself; P42212 is wild-type Aequorea GFP.

## Protein

```protein
name: "EGFP protein sample"
length: 239
source_plasmid: "GFP coding fragment"
source_feature: "EGFP CDS"
---
MVSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPT
LVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTL
VNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLA
DHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK*
```

## DNA Source

```sequence
ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC
GGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTAC
GGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACC
CTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTACCCCGACCACATGAAG
CAGCACGACTTCTTCAAGTCCGCCATGCCCGAAGGCTACGTCCAGGAGCGCACCATCTTC
TTCAAGGACGACGGCAACTACAAGACCCGCGCCGAGGTGAAGTTCGAGGGCGACACCCTG
GTGAACCGCATCGAGCTGAAGGGCATCGACTTCAAGGAGGACGGCAACATCCTGGGGCAC
AAGCTGGAGTACAACTACAACAGCCACAACGTCTATATCATGGCCGACAAGCAGAAGAAC
GGCATCAAGGTGAACTTCAAGATCCGCCACAACATCGAGGACGGCAGCGTGCAGCTCGCC
GACCACTACCAGCAGAACACCCCCATCGGCGACGGCCCCGTGCTGCTGCCCGACAACCAC
TACCTGAGCACCCAGTCCGCCCTGAGCAAAGACCCCAACGAGAAGCGCGATCACATGGTC
CTGCTGGAGTTCGTGACCGCCGCCGGGATCACTCTCGGCATGGACGAGCTGTACAAGTAA
```

<!-- molbio:cloning-provenance:start -->
%%
## Cloning provenance

```molbio-cloning
{
  "version": 1,
  "metadata": {
    "molbio-length": 239
  }
}
```
%%
<!-- molbio:cloning-provenance:end -->
