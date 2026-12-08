# Conflict Dashboard

The Conflict Dashboard checks the active vault for broken links, inconsistent
plasmid annotations, and duplicate names or barcodes. Each result identifies
the note or record to inspect.

## Open the dashboard

In the command palette, run **MolBio: Maintenance: Conflict dashboard**. **All** lists conflicts across the vault. Select a category tab to narrow the results.

## Conflict categories

### Missing parents

A note's `molbio-parent-notes` points to a note that MolBio cannot resolve.
Click **Open child note** to inspect the reference.

### Broken inventory links

A plasmid's `inventory-stocks` refers to a missing inventory item.
**Open plasmid** opens the note that contains the link. **Register stock**
opens Inventory with that plasmid selected. Use it when the missing link
represents a stock you want to register.

### Non-binding primers

MolBio checks the recorded primer against both strands of its linked plasmid,
including matches across the origin of a circular sequence. Click
**Open primer note** to inspect the sequence and target.

### Out-of-bounds features

A feature's start or end falls outside the plasmid's coordinates. Click
**Open plasmid** to inspect the feature and its source sequence.

The dashboard also reports frontmatter drift, duplicate inventory barcodes,
duplicate plasmid basenames, duplicate primer names, and duplicate feature
names with different coordinates.

## Rescan

After correcting a record, reopen the dashboard or click **Rescan** to refresh
the displayed results. The indexes refresh their cached facts when vault notes
change. [Index Health Panel](index-health-panel.md)

## Navigation and accessibility

Select the note name to open it. The dashboard closes when you navigate to
a note or open Inventory. Use the arrow keys to move between category tabs.
Home and End move to the first and last tabs.

## MCP and HTTP

Call `molbio_find_conflicts` or `POST /operations/find_conflicts` with an
empty object. The scan covers the active vault. The response groups the
results by category, including `missingParents`, `brokenInventoryLinks`,
`unbindingPrimers`, and `featureOutOfBounds`. Read `summary.total` for the
overall conflict count. [MCP tool reference](../mcp-server/README.md)

## See also

- [Inventory guide](inventory-guide.md)
- [Connections Center](connections-center-guide.md)
- [Feature index](feature-index.md)
