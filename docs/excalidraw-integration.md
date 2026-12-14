# Excalidraw integration

MolBio exports plasmid maps and relationship diagrams as editable Excalidraw
scenes. In Obsidian, install the Excalidraw community plugin to open a scene
in its editor or embed it in a note.
[Excalidraw community plugin](https://obsidian.md/plugins?id=obsidian-excalidraw-plugin)

## Output formats

The MCP and HTTP operations accept an `output` option.

| Option | File | Use |
| --- | --- | --- |
| `obsidian` (default) | `.excalidraw.md` | Open or embed in an Obsidian vault. |
| `raw` | `.excalidraw` | Import the JSON scene in a standalone Excalidraw editor. |

## Export a scene

- From the Connections Center, choose a lens and click **Export** to write
  the displayed graph.
- From an active note, run **MolBio: Export: Excalidraw scene from active note**.
- To export a notebook graph, run **MolBio: Export: Excalidraw scene from notebook graph**.
- To export the inventory graph, run **MolBio: Export: Excalidraw scene from inventory graph**.

## MCP and HTTP operations

For HTTP, send `POST /operations/<operation>` with the name from the list.
For MCP, add the `molbio_` prefix.

- `excalidraw_emit_plasmid` takes a parsed `plasmid`.
- `excalidraw_emit_graph` takes `nodes` and optional `edges`. Node coordinates
  are optional.
- `excalidraw_emit_connections` takes `centerNoteName` and `nodes`. It also
  accepts `lenses` and `edges`. Use `isCenter: true` to mark the center node.
- `excalidraw_emit_inventory` takes `items` and `plasmids` and connects the
  items to their linked plasmids.

Set `outputPath` to choose the destination. The operations preview by default.
Pass `write: true` to save the scene. The result includes `written`,
`sceneSize`, `output`, and `action`. A write uses a suffixed path if
the requested file exists and reports `action: "renamed"`. To replace an
existing scene, supply `overwrite: true` and its `expectedOutputRevision`.

## Open a scene outside Obsidian

Choose `output: "raw"` and import the resulting `.excalidraw` file in
Excalidraw. In Obsidian without the Excalidraw plugin, open the
`.excalidraw.md` note to read the Markdown wrapper and JSON.

## See also

- [Connections Center](connections-center-guide.md)
- [Companion plugins](companion-plugins.md)
- [Inventory guide](inventory-guide.md)
- [MCP tool reference](../mcp-server/README.md)
