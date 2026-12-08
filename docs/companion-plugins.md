# Companion plugins

MolBio stores notes in Markdown with properties, links, and task checkboxes.
You can use those notes with other Obsidian plugins. Find the community plugins
in **Settings → Community plugins → Browse**.

## Templater

Use the starter templates for plasmid notes, operation reports, and research
day notes. [Install and use the templates](templater-integration.md)

## Tasks

Tasks reads Markdown checkboxes and due dates in operation reports. Use a
Tasks query to list open checkboxes in a report folder. Replace `MolBio Reports`
if you use a different report folder.

```tasks
not done
path includes MolBio Reports
due on or before today
```

[Tasks and Calendar integration](tasks-calendar-integration.md)

## Calendar and Daily Notes

Enable **Daily notes** under **Core plugins** and set the date format to
`YYYY-MM-DD`. Add `[[YYYY-MM-DD]]` to a report to link its **Run on** date
to the daily note. In Calendar, open that date and check **Backlinks**.

## Dataview

Query the properties stored in MolBio notes. For example, list plasmids and
their stored lengths. The folder in this query is an example.

```dataview
TABLE WITHOUT ID file.link AS "Construct", molbio-length AS "Length"
FROM "Plasmids"
WHERE molbio-kind = "plasmid"
```

For the full set of fields, see the [Notebook schema](notebook-schema.md).

## Bases

Enable the **Bases** core plugin, then run **MolBio: Notebook: Create starter
Bases**. Open `MolBio Bases/Inventory.base` to browse inventory by location,
stock status, or linked plasmid. [Inventory guide](inventory-guide.md)

## Style Settings

In Style Settings, open **MolBio → Colors → Notebook graph roles** and
change **Construct role** to set the construct node color.
[Style Settings guide](style-settings.md)

## Smart Connections

When you enable Smart Connections, the Connections Center adds a
**Semantic** lens with matches from the Smart Connections index.

1. Open a plasmid note.
2. Run **MolBio: Visualize: Connections center**.
3. Click **Semantic**. If the index is still building, check its status
   in the Smart Connections pane.
4. Select a match to open its note.

## Excalidraw

Export a plasmid map or relationship graph as an editable scene. To show
the scene inside a note, add an Obsidian embed such as
`![[Example construct.excalidraw.md]]`.
[Excalidraw integration](excalidraw-integration.md)

## Pandoc Plugin

Generate a project package with **DOCX files** selected. Use the generated
README to render the assembled document with Pandoc.
[Pandoc and Zotero export](pandoc-zotero-integration.md)

## PDF++

Use PDF++ to link to a selected passage in a PDF in your vault. MolBio's
**MolBio: Import: Article by DOI…** command creates a note for the article.
Paste the selection link into that note to keep the passage and its
reference together.
