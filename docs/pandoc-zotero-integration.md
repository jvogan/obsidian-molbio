# Pandoc and Zotero export

MolBio can include Markdown and citation files for Pandoc in a project export.
Pandoc reads the exported files to render Word, PDF, or HTML documents.

## Enable the Pandoc files

1. Run **MolBio: Export: Share project package…** from the command palette.
2. Select **DOCX files**. This option is off by default.
3. Review the export and click **Write package**.

For MCP or HTTP, set `pandocFriendly: true` on
`molbio_export_package_materialize` or `POST /operations/export_package_materialize`.

## Package files

| File | Contents |
| --- | --- |
| `complete-project.md` | Assembled project document. |
| `references.json` | CSL JSON entries keyed by the citation IDs in the notes. |
| `pandoc.yaml` | Pandoc defaults that enable citeproc and name the bibliography and filter. |
| `math-filter.lua` | Filter that renders disallowed TeX as code and checks image paths. |
| `manifest.tsv` | List of exported files and their checksums. |

Use the filenames in the package README. MolBio can add suffixes to resolve
name collisions.

## Markdown conversion

MolBio converts wikilinks in the exported note copies to Markdown links.
Image paths point to image files inside the package and are relative to the
package folder, where you run Pandoc. MolBio renders excluded image targets
as plain text. Obsidian block embeds become links. MolBio preserves citation
markers such as `[@example-key]`.

## Add Zotero citations and render

1. Export the relevant Zotero entries as CSL JSON. To supply them through MCP
   or HTTP, pass a `cslLibrary` object keyed by each entry's `id`. Use the same
   IDs in your note citations.
2. Preview the export with `write: false`. If the preview reports missing
   citation metadata, add the matching entry and preview again.
3. Write with `write: true` and the `previewReceipt` from the reviewed preview.
   [MCP write review](non-claude-mcp-guide.md#write-review)
4. Install Pandoc 3.12.1 or later. For PDF rendering, install LuaLaTeX from
   TeX Live 2025 or later. Open a terminal in the package folder and use the
   commands in its generated README. For example, with the default filenames:

   ```sh
   pandoc complete-project.md --defaults pandoc.yaml --to docx -o ../report.docx
   pandoc complete-project.md --defaults pandoc.yaml --to latex --pdf-engine=lualatex -o ../report.pdf
   ```

When you render individual notes, list their paths from `manifest.tsv` in
reading order. Write rendered files outside the package.

## Pandoc defaults

The export uses a fixed Markdown reader. For MCP and HTTP requests,
`pandocDefaults` accepts supported overrides. MolBio reports a warning
for a replacement reader or disallowed settings.

## Sample `pandoc.yaml`

```yaml
from: "markdown+citations-raw_html-raw_tex-raw_attribute+tex_math_dollars-tex_math_single_backslash-tex_math_double_backslash-latex_macros-yaml_metadata_block+fenced_code_blocks+backtick_code_blocks-simple_tables-multiline_tables-grid_tables"
citeproc: true
bibliography: references.json
filters:
  - math-filter.lua
```

This sample shows a package whose combined document retains allowed math. The
writer enables `+tex_math_dollars` and fixes the code-fence and table
extensions so Pandoc reads the same spans as the math check. When the combined
document has no allowed math, the writer uses `-tex_math_dollars` and omits
those code-fence and table switches. Raw HTML is off, so HTML in a note prints
as text in a Pandoc export, except `<sub>`, `<sup>`, and `<br>`.

## Citation conventions

Pandoc matches `[@key]` in note text to the `id` in a CSL JSON entry. For more
than one citation in a group, use `[@example-one; @example-two]`. An unresolved
key receives a placeholder entry in `references.json`.

## Regenerate the package

To update citations or change which notes are included, change the export
inputs and create another package. The manifest checksums describe the files
MolBio wrote.

## See also

- [Companion plugins](companion-plugins.md)
- [Notebook schema](notebook-schema.md)
