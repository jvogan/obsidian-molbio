# Codon optimizers

MolBio reports codon adaptation index (CAI), GC content, and other metrics
for synonymous alternatives to a coding sequence. It checks that each
alternative translates to the same protein.

## Built-in optimizers

| ID | Ranking criterion |
| --- | --- |
| `classic-best` | Highest-usage synonymous codon at each position. |
| `synthesis-balanced` | CAI, local GC, rare codons, repeats, and restriction motifs. |
| `harmonized-usage` | Similarity to the selected usage distribution and sequence metrics. |
| `balanced-sampling` | Synonymous sampling trading codon frequency against GC balance and repeats. |
| `balanced-gc` | Proximity to 50% GC. |
| `low-repeat` | Fewer repeated sequence patterns. |

## E. coli preset provenance

The `ecoli-k12` table is labelled **E. coli K-12**. Its source reads "Codon
usage of the annotated coding sequences of RefSeq NC_000913.3 (within 0.03 per
codon)", and its version is `NC_000913.3`. The weights are relative synonymous
fractions. Each is within 0.03 (mean 0.004) of the genome-wide use of that
codon in the 4,300 annotated protein-coding sequences of that record
(1,330,036 codons, start codons excluded, each amino-acid family normalized
to 1).

The *S. cerevisiae*, human, mouse, and *Drosophila* tables cite the Kazusa
Codon Usage Database. CAI measures adaptation to the selected table. Use
experimental measurements to assess expression.

## Extension contracts

Trusted plugin code can register an optimizer with `registerCodonOptimizer`
or a usage table with `registerCodonUsageTable`. These registrations apply
to the running plugin. MolBio validates candidate length, bases, and protein
identity before ranking.

## HTTP and MCP

Read the available optimizer and usage table IDs with `GET /codon-optimization`
or `molbio_list_codon_optimizers`. The analysis endpoint is
`POST /optimize-codons` and the MCP tool is `molbio_optimize_codons`.
Both accept either `sequence` or `plasmid` with `featureIndex`.
[MCP tool reference](../mcp-server/README.md)
