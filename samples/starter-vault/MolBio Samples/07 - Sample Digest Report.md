---
type: "molbio-operation-report"
molbio-kind: "operation-report"
molbio-operation: "restriction-digest"
molbio-operation-status: "succeeded"
created: "2026-12-07"
molbio-source-note: "[[pUC19.md]]"
molbio-parent-notes:
  - "[[pUC19.md]]"
molbio-digest-enzymes:
  - "EcoRI"
  - "HindIII"
artifacts:
  - "MolBio Samples/07 - Sample Digest Gel.png"
cssclasses:
  - "molbio-digest-report"
tags:
  - "molbio"
  - "operation-report"
state: ready
---

# pUC19 · EcoRI + HindIII digest

EcoRI and HindIII cut [[pUC19.md|pUC19]] (circular, 2,686 bp) into 2 fragments: 2,635 bp, 51 bp.

- Enzymes: EcoRI (GAATTC, 1 site) · HindIII (AAGCTT, 1 site)
- Simulation mode: Ignores methylation
- Computed: 2026-12-07 from source revision `64674123ab21`

## Fragments

| # | Size (bp) | Coordinates | Left end | Right end |
| ---: | ---: | --- | --- | --- |
| 1 | 2,635 | 285..233 (spans origin) | EcoRI · 5′ AATT | HindIII · 5′ AGCT |
| 2 | 51 | 234..284 | HindIII · 5′ AGCT | EcoRI · 5′ AATT |

## Gel

![[MolBio Samples/07 - Sample Digest Gel.png|560]]

## Files

- [[MolBio Samples/07 - Sample Digest Gel.png|Gel image (PNG)]] · SHA-256 `0360e86536c8f5e9…`

<!-- molbio:digest-report-record:start -->
%%
## Structured report

```json
{
  "operation_name": "restriction-digest",
  "source_revision": {
    "version": 1,
    "scope": "template-bases-v1",
    "path": "pUC19.md",
    "revision": "sha256:64674123ab21ed164993a2f542949576e97ed192cfd1ddb5653630c4e964c28b"
  },
  "status": "succeeded",
  "summary": "EcoRI + HindIII digest of pUC19. 2 fragments: 2,635 bp, 51 bp.",
  "by": "molbio-samples",
  "started_at": null,
  "completed_at": "2026-12-07T12:00:00.000Z",
  "duration_ms": null,
  "subject": {
    "name": "pUC19",
    "type": "plasmid",
    "path": "pUC19.md"
  },
  "inputs": [
    {
      "label": "Restriction enzyme",
      "value": "EcoRI"
    },
    {
      "label": "Restriction enzyme",
      "value": "HindIII"
    },
    {
      "label": "Methylation context",
      "value": "unknown"
    },
    {
      "label": "Methylation mode",
      "value": "sequence-only"
    },
    {
      "label": "Host methylation",
      "value": "{}"
    },
    {
      "label": "Source topology",
      "value": "circular"
    },
    {
      "label": "Source length",
      "value": 2686,
      "unit": "bp"
    }
  ],
  "outputs": [
    {
      "label": "Fragments",
      "value": 2
    },
    {
      "label": "Fragment 1",
      "value": 2635,
      "unit": "bp"
    },
    {
      "label": "Fragment 2",
      "value": 51,
      "unit": "bp"
    }
  ],
  "artifacts": [
    {
      "path": "MolBio Samples/07 - Sample Digest Gel.png",
      "kind": "image",
      "mime": "image/png",
      "sha256": "0360e86536c8f5e99e8a9e00c61542fabf2fa14e76d7bdded950dc73678ce7ed",
      "source": "Restriction digest",
      "role": "image",
      "label": "Gel image (PNG)"
    }
  ],
  "warnings": [],
  "errors": [],
  "metadata": {
    "molbio-digest-fragments": [
      {
        "start": 285,
        "end": 233,
        "length": 2635
      },
      {
        "start": 234,
        "end": 284,
        "length": 51
      }
    ]
  }
}
```
%%
<!-- molbio:digest-report-record:end -->

<!-- molbio:cloning-provenance:start -->
%%
## Cloning provenance

```molbio-cloning
{
  "version": 1,
  "metadata": {
    "molbio-node-state": "ready"
  }
}
```
%%
<!-- molbio:cloning-provenance:end -->
