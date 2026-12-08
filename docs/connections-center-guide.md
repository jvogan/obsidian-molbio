# Connections Center

The Connections Center shows the relationships around a vault note in one
graph. Open the note and run **MolBio: Visualize: Connections center** from
the command palette.

## Lenses

Click a lens to filter the graph. **All** combines the graph lenses and shows
each note once.

| Lens | Relationships |
| --- | --- |
| Lineage | Parent and derived plasmid notes. |
| Construction | Operations and their inputs, primers, and outputs. |
| Notebook | Typed links between notebook records. |
| Similarity | Notes with shared relationship facts, such as parents, stocks, or linked plasmids. |
| Provenance | Operation events linked to the target note. |

If **Similarity** has no matches, **Compute sequence similarity** opens the
sequence comparison tool. If you enable Smart Connections, the **Semantic**
lens shows matches from its index. [Companion plugins](companion-plugins.md#smart-connections)

## Navigate the graph

1. Select a node. The details show its vault path, role, depth, and source lenses.
2. Click **Show this construct's connections** to use that note as the target.
3. Use the **Depth** control to show direct links or include notes two links away.
4. To return to the active note and clear saved positions, click **Reset**.

## Saved layout

MolBio saves the active lens, depth, and manually positioned nodes per vault.
When the graph changes, MolBio checks whether the saved positions still apply.

## Keyboard navigation

Click **List** (shown with the item count, such as **List (4)**) or press Cmd+L on macOS or Ctrl+L on Windows and Linux.
Use Tab to move through nodes in the active lens. Press Enter or Space to
select the highlighted node.

## Theme settings

Use Style Settings to change role colors and lens colors.
[Style Settings guide](style-settings.md)

## MCP and HTTP

Call `molbio_connections_center_build` or
`POST /operations/connections_center_build` with the note's vault-relative
`targetPath`. The response includes `nodes`, `edges`, `byLens`, and `summary`.
Set `maxDepth` to change how many links the operation follows from the target.
Set `includeSimilarity: false` to omit the relationship similarity results.

If you already have graphs to combine, pass them to
`molbio_notebook_connections_build`. It accepts a `targetPath` and optional
`notebookGraph`, `lineageNotes`, `constructDeps`, `similarity`, and `provenance`.

## Workflows

- To inspect a plasmid's parents and derivatives, open its note and select **Lineage**.
- To find the operation that produced a construct, select **Construction** and
  follow the links between the construct, operation, and inputs.
- To find notes with related parents or stocks, select **Similarity**.

## See also

- [Inventory guide](inventory-guide.md)
- [MCP setup](non-claude-mcp-guide.md)
