# Strategy Canvas

Strategy Canvas writes an Obsidian `.canvas` file that records a cloning plan.
It arranges cards for the backbone, insert, primers, operations, and final
plasmid. Linked operation reports appear in a separate column.

## Open Strategy Canvas

Run **MolBio: Cloning: Strategy canvas from plasmid** from the command palette.
For an MCP or HTTP client, use `molbio_canvas_strategy_emit` or
`POST /operations/canvas_strategy_emit`.

## Choose a plasmid and fill out the form

1. If MolBio opens the picker, choose the source plasmid. When a plasmid note or a Molecular Workbench tab showing a plasmid is active (or when no Markdown note is active and a Molecular Workbench plasmid tab is open), MolBio uses that active plasmid context and opens the form directly without showing the picker. If a non-plasmid Markdown note is active, MolBio opens the picker even when a plasmid note is open in another tab.
2. Enter an **Insert name** and select the assembly **Method**. The default
   method is **Gibson**. The form also offers **Ligation**, **PCR**, and
   **Golden Gate**.
3. Under **Primers**, enter names or vault paths, separated by commas or
   newlines. To select a primer through the picker, click **Choose primer**.
4. Under **Digest enzymes**, enter enzyme names separated by commas or newlines.
5. To put more plasmids on the same canvas, click **+ Add construct** under
   **Additional constructs (optional)**. MolBio gives each construct its own row.
6. To set a different destination, enter a vault-relative **Canvas file path**.
   For a single construct, the default is `<plasmid-folder>/<plasmid-name>-strategy.canvas`.
7. Check the preview and click **Generate canvas**.

## Preview and validation

The preview shows the layout, card count, and warnings. The warnings flag
unresolved primer names, duplicate enzymes, PCR with missing primers, and
ligation with missing digest enzymes. MolBio displays up to 12 primer cards.

## Resolve primer references

The form accepts primer names and vault paths. For a single construct,
enter the primers you want on the canvas. With additional constructs, an
empty **Primers** field uses each plasmid's `primers` or `oligos` property.
In MCP or HTTP, omit `primerPaths` to read those properties or pass `[]`
for an empty list.

## Reports column

MolBio displays up to five linked operation reports for each construct.
For example, an operation-report note with a `target` property pointing to
the plasmid can appear as a file card.

## Restore a failed attempt

If generation fails, the form can offer **Restore previous attempt?** the
next time you choose that plasmid. Click **Restore** to reuse the field values,
**Discard** to clear them, or **Never show again** to turn off the prompt.

## Choose an output path

If an existing file blocks the form's write, choose **Rename**, **Overwrite**,
or **Cancel**. **Rename** writes to the next available suffixed path.
Edits in Obsidian Canvas stay in the canvas file.

## MCP and HTTP

Send the source plasmid's vault-relative path as `targetPlasmidPath`. Read the
source note's revision with `molbio_read_plasmid` or `GET /plasmids/:name`.
Pass that revision as `expectedRevision` in MCP or `If-Match` in HTTP.

Optional inputs include `insertName`, `primerPaths`, `digestEnzymes`,
`assemblyMethod`, and `outputPath`. The result includes `canvasPath`,
`nodeCount`, `warnings`, and `action`. When the requested path exists, the
operation writes a suffixed filename and returns `action: "renamed"` and
`requestedPath`. To replace the existing canvas, pass `overwrite: true` and
its current `expectedOutputRevision`. The source revision still belongs in
`expectedRevision` or `If-Match`.

## See also

- [Connections Center](connections-center-guide.md)
- [MCP tool reference](../mcp-server/README.md)
