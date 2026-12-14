# MolBio notebook schema

MolBio uses Markdown notes with optional properties for identity, lineage,
review, and links to research files.

## Note content and properties

The `plasmid`, `sequence`, and `protein` blocks hold the sequence and its
annotations. MolBio reads structured parent properties when present and can
also read a prose link in the form `Derived from [[source]]`.

## Hidden MolBio metadata

MolBio stores generated metadata in a versioned `molbio-cloning` block
inside an Obsidian comment. To review which properties can move into that
block, run **MolBio: Notebook: Tidy generated properties…**. Review the preview
and click **Apply tidy**. The preview identifies values that stay in
Properties, including values with inline comments or values you changed.

A Notebook entry has a stable `molbio_id` that follows the note when you
rename or move it. MolBio reads that ID from hidden metadata or Properties.

## Verification and sequence fields

MolBio reads verification details from properties with the
`molbio-verification-` prefix.

| Property | Value |
| --- | --- |
| `molbio-verification-status` | Verification status. |
| `molbio-verification-at` | Review timestamp. |
| `molbio-verification-trace` | Trace reference. |
| `molbio-verification-reference` | Sequence reference. |
| `molbio-verification-identity` | Alignment identity percentage. |
| `molbio-verification-mismatches` | Mismatch count. |
| `molbio-verification-insertions` | Insertion count. |
| `molbio-verification-deletions` | Deletion count. |
| `molbio-verification-net-length-change` | Net length change. |
| `molbio-verification-protein-consequence` | `not-evaluated`, `indeterminate`, or `evaluated`. |

Detailed coding-sequence and indel results are stored in the Sanger
operation report. Protein consequence status depends on coding-sequence
analysis.

## Optional structured fields

| Property | Value |
| --- | --- |
| `molbio-kind` | Note category, such as `plasmid`, `protein`, or `operation-report`. |
| `molbio-status` | Canonical lifecycle status (such as `draft`, `active`, or `archived`). Takes precedence over `status` and `state` when present (project entry cards read `molbio-status` then `status`). |
| `molbio-review-status` | Review workflow flag (`open`, `needs-review`, `reviewed`, or `dismissed`). In project entry cards, `needs-review` (or `requested`, unless reviewed or dismissed) overrides `archived`. In graph views, it maps to `review` ahead of `archived` only when no explicit `molbio-node-state`, `failed`/`error` status, `molbio-has-sequence: false`, or explicit `curation-status`/`molbio-curation-status` takes precedence. |
| `molbio-notebook-schema` | Schema identifier (for example `molbio.notebook.v2`) written on structured reports and records. |
| `molbio-length` | Sequence length (also read from unprefixed `length`). |
| `molbio-topology` | `linear` or `circular` for plasmids (also read from `topology`). |
| `molbio-has-sequence` | Whether the note contains a sequence (also read from `has-sequence`). |
| `molbio-feature-types` | Feature types for filtering. |
| `molbio-parent-notes` | Parent note names or paths. |
| `molbio-parent-ids` | Parent MolBio IDs, when available. |
| `molbio-derived-from`, `molbio-source-note`, `molbio-operation-inputs` | Source and input links recorded on derived notes and operation reports. |
| `molbio-operation` | Operation slug. |
| `molbio-last-sync` | Time of the explicit metadata sync. |

MolBio can derive summary properties from a note when an explicit override is absent, and stores or reads both visible and hidden forms: `role`, `state` (`molbio-node-state`), `review-badges` (`molbio-review-badges`), `evidence-count` (`molbio-evidence-count`), `lineage-depth`, `last-activity`, and sequence metadata (`gc-percent`, `feature-count`, `unique-cutters`).

In graph views, effective node state resolves in this order: an explicit `molbio-node-state` (unless set to `verified` when direct verification is unchecked or stale), then `failed`/`error` status, `warning`/`needs-review`/`review` status, `molbio-has-sequence: false` (`missing-sequence`), curation status (`curation-status`, then `molbio-curation-status`, then `molbio-review-status`; values `draft`, `unreviewed`, or `needs-review` map to `review`), verified status, `archived`, and finally other status values or `ready`. For example, an archived note with `curation-status: curated` and `molbio-review-status: needs-review` remains `archived` in graphs because `curation-status` takes precedence over `molbio-review-status`. In generated Obsidian Bases tables, the **State** column checks `curation-status`/`molbio-curation-status` rather than `molbio-review-status`, while `Review Queue.base` filters directly on `molbio-review-status: needs-review`.

## New notebook entry properties

**MolBio: New: Notebook entry…** writes a minimal visible frontmatter block and puts `molbio_id` in the hidden `molbio-cloning` block:

- Every new entry sets `created` (`YYYY-MM-DD` local date), `status: draft`, and either `molbio-research-kind` (for research templates) or `molbio-kind` (for non-research templates).
- Selecting a project adds `project`, and attaching device files adds `molbio-artifacts`.
- Template-specific fields:
  - **Article / citation**: `authors`, `year`, `doi`, `title`.
  - **Part record**: `part-id`, `part-status`, `curation-status`, `part-level`, `level-slot`, `part-role`, `part-family`, `part-module`, `assembly-system`, `assembly-grammar`, `fusion-sites`, `domestication-status`, `source-links`, `molbio-parent-notes`, `inventory-stocks`, `inventory-placeholders`, `molbio-verification-status`.
  - **Assembly level**: `assembly-level`, `level-scope`, `assembly-system`, `assembly-grammar`, `curation-status`, `accepted-fusion-sites`, `level-slots`, `part-roles`, `entry-parts`, `output-parts`, `molbio-parent-notes`, `source-links`, `domestication-rules`, `output-molecule-type`, `molbio-verification-status`.
  - **Primer / oligo record**: `sequence`, `target-plasmid`, `source-links`, `inventory-stocks`, `inventory-placeholders`.
  - **Sequencing verification**: `molbio-verification-status` (`unverified` initially).

## Research objects

The `molbio-research-kind` property describes records such as experiments,
samples, datasets, articles, artifacts, protocols, and projects. Use
`molbio-artifacts` for linked files and `molbio-citations` for references.

- **MolBio: Library: Artifact inbox** lists unregistered vault files.
- **MolBio: Import: Article by DOI…** looks up citation data in Crossref
  and creates an article note.
- **MolBio: Export: Share project package…** writes `ro-crate-metadata.json`,
  `manifest.tsv`, and copies of included notes and linked files.

## Activity metadata

An activity record uses `t` for the timestamp, `a` for the action, `d` for
details, and `b` for the actor. A record can include structured provenance
under `m`.

```yaml
activity:
  - t: 2026-01-01T12:00:00.000Z
    a: ligation
    d: Example plasmid
    b: user
    m:
      operationId: ligation
      outputNotePath: Example plasmid.md
      resultStatus: succeeded
```

## Generated notes

A generated note can include source links, review notes, warnings, and next
actions. An operation report records the operation as `operation` and
`molbio-operation`, and its status as `molbio-operation-status`.

## Review notebook records

Run **MolBio: Library: Notebook** and open **Review** to find records that
need metadata, source, or verification work. Open a result to see the
underlying note.

## Notebook entry templates

MolBio has templates for experiments, cloning plans, projects, operation
reports, primers, sequencing verification, and other research records. Use
**MolBio: Notebook: Create editable templates…** to create Markdown
templates you can edit in your vault.
