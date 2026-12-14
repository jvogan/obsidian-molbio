---
name: "GFP coding fragment"
created: 2026-10-18
molbio-kind: plasmid
molbio_id: "mbp_sample_gfp_fragment"
aliases:
  - "GFP coding fragment"
tags:
  - "sample"
cssclasses:
  - molbio-workbench-note
has-sequence: true
length: 732
topology: linear
---

# GFP coding fragment


A short linear stretch of DNA that codes for enhanced green fluorescent protein (EGFP — a glowing protein tag used to track cells and proteins), after a ribosome binding site. Use it to try translation, primer design, alignment, and feature inspection.

Source: EGFP CDS from pEGFP-N1, GenBank U55762.1 bases 679..1398 (protein AAB02574.1).

```plasmid
id: "mbp_sample_gfp_fragment"
name: "GFP coding fragment"
length: 732
topology: "linear"
sequence: |
  TAAGGAGGAAAAATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGG
  ACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCT
  GACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACC
  TACGGCGTGCAGTGCTTCAGCCGCTACCCCGACCACATGAAGCAGCACGACTTCTTCAAGTCCGCCATGC
  CCGAAGGCTACGTCCAGGAGCGCACCATCTTCTTCAAGGACGACGGCAACTACAAGACCCGCGCCGAGGT
  GAAGTTCGAGGGCGACACCCTGGTGAACCGCATCGAGCTGAAGGGCATCGACTTCAAGGAGGACGGCAAC
  ATCCTGGGGCACAAGCTGGAGTACAACTACAACAGCCACAACGTCTATATCATGGCCGACAAGCAGAAGA
  ACGGCATCAAGGTGAACTTCAAGATCCGCCACAACATCGAGGACGGCAGCGTGCAGCTCGCCGACCACTA
  CCAGCAGAACACCCCCATCGGCGACGGCCCCGTGCTGCTGCCCGACAACCACTACCTGAGCACCCAGTCC
  GCCCTGAGCAAAGACCCCAACGAGAAGCGCGATCACATGGTCCTGCTGGAGTTCGTGACCGCCGCCGGGA
  TCACTCTCGGCATGGACGAGCTGTACAAGTAA
features:
  - { id: "mbf_sample_gfp_rbs", name: "RBS", start: 1, end: 12, strand: "+", type: "misc_feature" }
  - { id: "mbf_sample_gfp_cds", name: "EGFP CDS", start: 13, end: 732, strand: "+", type: "CDS", notes: "EGFP CDS from pEGFP-N1, GenBank U55762.1 bases 679..1398 (protein AAB02574.1)." }
```

```sequence
plasmid: "GFP coding fragment"
source: "."
wrap: 60
complement: true
```

## Review

- Source: MolBio bundled sample
- Operation: molbio-bundled-sample
- Output length: 732 bp
- Feature carryover: 2 features
- Provenance: created
- Next: annotate, run an operation, export, or open Notebook.

<!-- molbio:cloning-provenance:start -->
%%
## Cloning provenance

```molbio-cloning
{
  "version": 1,
  "metadata": {
    "molbio-has-sequence": true,
    "molbio-length": 732,
    "molbio-topology": "linear"
  }
}
```
%%
<!-- molbio:cloning-provenance:end -->
