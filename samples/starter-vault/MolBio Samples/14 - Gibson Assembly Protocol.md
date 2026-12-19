---
title: "Gibson Assembly and Colony Screen Protocol"
molbio-kind: "other"
molbio-research-kind: "protocol"
molbio-review-status: "reviewed"
molbio_id: "mbp_sample_gibson_protocol"
project: "[[MolBio Samples/00 - Sample Project.md]]"
created: "2026-12-18"
doi: "10.1038/nmeth.1318"
citekey: "gibson2009"
citation:
  title: "Enzymatic assembly of DNA molecules up to several hundred kilobases"
  doi: "10.1038/nmeth.1318"
  citekey: "gibson2009"
  year: 2009
  journal: "Nature Methods"
  authors:
    - name: "Daniel G. Gibson"
    - name: "Lei Young"
    - name: "Ray-Yuan Chuang"
    - name: "J. Craig Venter"
    - name: "Clyde A. Hutchison III"
    - name: "Hamilton O. Smith"
references:
  - "[[MolBio Samples/15 - Gibson 2009 Assembly Paper.md]]"
materials:
  - "[[MolBio Samples/01 - pET28a Expression Vector.md]]"
  - "[[MolBio Samples/04 - GFP Coding Fragment.md]]"
tags:
  - molbio
  - sample
  - protocol
---

# Gibson Assembly and Colony Screen Protocol

## Purpose

Assemble [[MolBio Samples/11 - pET28a-EGFP.md|pET-28a(+)-EGFP]] from the linearized [[MolBio Samples/01 - pET28a Expression Vector.md|pET-28a(+)]] backbone and PCR-amplified [[MolBio Samples/04 - GFP Coding Fragment.md|EGFP CDS]] insert with 20 bp terminal homology overlaps, then track colony screening in a 96-well plate layout.

## Sources

- Project: [[MolBio Samples/00 - Sample Project.md|Sample Project]]
- Method reference: [[MolBio Samples/15 - Gibson 2009 Assembly Paper.md|Gibson et al. (2009) Nature Methods]]
- Target construct: [[MolBio Samples/11 - pET28a-EGFP.md|pET-28a(+)-EGFP]]
- Plate layout: companion file `MolBio Samples/16 - Sample Colony Screen Plate.csv` in the sample folder (open with **Plate map** in a local vault)

## Inputs

- Backbone: [[MolBio Samples/01 - pET28a Expression Vector.md|01 - pET28a Expression Vector]] (region 204..157, 5,323 bp)
- Insert: [[MolBio Samples/04 - GFP Coding Fragment.md|04 - GFP Coding Fragment]] (EGFP CDS 13..732, 720 bp plus 20 bp homology tails)
- 2× isothermal assembly master mix (T5 exonuclease, Phusion polymerase, Taq DNA ligase)

## Steps

1. Amplify the EGFP CDS with the 20 bp overlap primers listed in the assembled construct note and confirm a single 760 bp amplicon by agarose gel.
2. Mix 50 ng linearized pET-28a(+) backbone with a 2:1 molar excess of purified EGFP amplicon in 20 µL total 1× isothermal assembly reaction.
3. Incubate at 50 °C for 30 minutes, then chill on ice.
4. Transform 2 µL into chemically competent *E. coli* and plate on kanamycin (50 µg/mL) agar.
5. Array colonies into a 96-well layout matching `MolBio Samples/16 - Sample Colony Screen Plate.csv` and confirm junctions by Sanger sequencing.

## Parameters and Calculations

- Overlap length: 20 bp per junction (Tm 64.6 °C and 63.1 °C)
- Expected product size: 6,043 bp circular plasmid
- Expected fusion ORF: 271 aa N-terminal 6xHis-thrombin-T7-EGFP

## Review

- [x] Method citation and DOI recorded
- [x] Source backbone and insert notes linked
- [x] Expected product linked and colony plate layout documented
