# Index Health Panel

The Index Health Panel shows the state of the graph, conflicts, and similarity
indexes. It also shows shared cache metrics and note counts for the active vault.

## What it shows

The panel displays your MolBio version and the last build error for each index.
It updates once a second while visible.

## Open the panel

In the command palette, run **MolBio: Maintenance: Index health**. To show the Index Health ribbon icon, enable
**Show advanced ribbon icons** under **Settings → MolBio → Layout → Customize layout**.

## Index states

| State | Meaning |
| --- | --- |
| `init` | The index has yet to build. |
| `building` | A build is in progress. |
| `ready` | The index has a result ready to use. |
| `stale` | A vault change has invalidated the index. |
| `error` | The last build failed. |
| `disposed` | MolBio has released the index. |

## Index metrics

Each card includes rebuilds, cache hits, build duration, and build and
invalidation times. The Graph card also reports applied changes and full
rebuild fallbacks. The Conflicts card shows shared cache hits and size. The
Similarity card shows how many notes it scored and how many pairs met the
similarity threshold.

## Per-file extract cache

The graph and conflicts indexes share cached facts from notes. The card counts
entries, hits, misses, and evictions. The hit ratio is the share of lookups
that reuse cached facts.

## Vault snapshot

The panel counts Markdown notes in the vault. It reports separate counts for
`molbio-kind: plasmid`, `molbio-kind: inventory`, and `molbio-kind: stock`.

## Actions

| Action | Result |
| --- | --- |
| **Rebuild graph** | Rebuilds the graph index. |
| **Rebuild all** | Rebuilds the graph, conflicts, and similarity indexes. |
| **Clear cache** | Clears the shared cache of note facts. |
| **Export JSON** | Copies the panel snapshot to your clipboard. |

## Troubleshooting

1. If a graph or conflict result looks stale, check the index state and the
   last invalidation time.
2. If the index reports an error, read the message on its card.
3. To refresh both the cached facts and the indexes, click **Clear cache**,
   then **Rebuild all**.

## JSON export

The snapshot includes the capture time, MolBio version, index states and
metrics, shared cache totals, and vault note counts. Review the full error
messages for vault paths or other private details before sharing the JSON.
The counters start fresh when you reload MolBio.

## See also

- [Connections Center](connections-center-guide.md)
- [Conflict Dashboard](conflict-dashboard.md)
- [Feature index](feature-index.md)
