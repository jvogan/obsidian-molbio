# Primer design defaults

MolBio uses these defaults for PCR primer design.

| Setting | Default |
| --- | --- |
| Target melting temperature (Tm) | 60 °C |
| Tm tolerance | ±3 °C |
| Max Tm difference (pair) | 3 °C in flanking mode (defaults to Tm tolerance); endpoint mode enforces a hard cap only when **Max ΔTm (°C)** is explicitly set |
| Primer length | 18–27 nt |
| GC content | 20–80% |
| Product size (flanking mode) | 100–3000 bp |
| Flanking search window | 40 bp (expands up to 3× — 120 bp by default — capped at 160 bp; 80 bp for single-primer Sanger design) |
| Returned candidate pairs | up to 10 |

The score favors the target Tm (within 2 °C preferred) and 50% GC (40–60% preferred). It also favors one to three G or C bases within the final five positions at the 3′ end. A run of more than five identical bases fails the design limits. MolBio ranks pairs that meet the limits ahead of pairs that fail them. Gibson assembly uses a separate 18–35 nt range for annealing arms, and Golden Gate assembly uses 18–40 nt.

In flanking pair mode, pairs whose annealing Tm values differ by more than **Max ΔTm (°C)** (defaulting to the Tm tolerance, 3 °C) are excluded. In endpoint mode (**Primers at the region ends**, or when a linear target touches base 1 or the sequence end), MolBio prefers pairs within the Tm tolerance (3 °C) and warns when the best achievable pair exceeds it, but still returns that pair as outside limits unless you enter an explicit **Max ΔTm (°C)** under **Advanced constraints** (blank by default). Single-primer Sanger mode scores each primer independently without a pair-difference limit.

## Melting temperature and reaction conditions

MolBio calculates primer Tm with the `primer3 2.3.1 oligotm` method: SantaLucia 1998 nearest-neighbor parameters with the Owczarzy 2008 mixed-salt correction.

| Reaction parameter | Default |
| --- | --- |
| Monovalent salt (`Na+`) | 50 mM |
| Magnesium (`Mg2+`) | 1.5 mM |
| dNTPs | 0.6 mM |
| Primer concentration | 50 nM |

Template-local specificity scans both strands of the template for additional binding sites with up to three mismatches that match the two 3′-terminal bases and lowers pair scores for off-target sites.

## Structure checks

MolBio checks hairpins, self-dimers, and dimers between the two primers using SantaLucia & Hicks 2004 folding parameters with the `thal` entropy salt correction, evaluated at 37 °C (up to 80 nt in live PCR checks).

- **Hard structure limit:** A predicted structure Tm above 47 °C fails the structure check. The warning names the structure and its predicted Tm.
- **Advisory ΔG warnings:** MolBio also flags self-dimers at `≤ −9 kcal/mol` (score penalty starts below `−6 kcal/mol`), hairpins at `≤ −3 kcal/mol` (score penalty starts below `−2 kcal/mol`), and cross-dimers below `−6 kcal/mol` (warning and score penalty). ΔG warnings lower rank and appear in warnings without failing the hard design limit on their own.

If the search finds no pair that meets both design and structure limits, MolBio reports that outcome. Review the reported warnings along with the rank and score. The predictions describe the supplied template and primer sequences. Experimental performance requires verification.
