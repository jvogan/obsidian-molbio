# Inventory and registry

MolBio stores each inventory item as a Markdown note with properties for its
kind, amount, and storage location. Open **MolBio: Library: Inventory** to
browse, register, and update stock. To share stock records across computers,
use [team inventory](team-inventory-workflow.md).

In a stock note, select **Lot history** to see the five most recent transactions.
Select **Show more** for older records. Opening the history leaves the note unchanged.

## Why store inventory in the vault

A stock note can link to its plasmid note, and Connections Center can show
that relationship. Inventory and Obsidian Bases read the same vault notes.
A connected MCP client can also read the inventory.

## Item kinds

Set `kind` in the stock note.

| Kind | Example use |
| --- | --- |
| `tube` | A sample tube or aliquot |
| `strain` | A strain with an optional parent record |
| `oligo` | A primer or probe with a `sequence` field |
| `plasmid-stock` | A plasmid sample linked to a plasmid note |
| `cell-line` | A cell line |
| `antibody` | An antibody stock |
| `chemical` | A reagent or buffer |
| `enzyme` | An enzyme stock |
| `kit` | A kit |
| `other` | An uncategorized item |

When a note omits `kind`, MolBio reads it as `other`. Bulk import checks the
kind in each row before saving.

Keep `_molbio/inventory-ownership.json` with the vault backup. MolBio uses it to
protect stock notes whose properties become unreadable and to detect conflicts
over IDs, barcodes, and wells. Repair unreadable stock properties before
reusing a claim. Use one vault to manage a shared stock folder because each
vault records its own claims.

## Parts and assembly levels are organization notes

Use `molbio-kind: part` for a reusable part record and
`molbio-kind: assembly-level` for a level definition. Use
`molbio-kind: inventory` for the material in storage. The starter
`Parts.base` and `Assembly Levels.base` display the organization notes.

### Use your own organization system

Set the names you use in your notebook for `part-level`, `part-role`,
`level-slot`, and `assembly-system`. Use links to connect the level
definition to its parts. The following examples describe note organization.

An example part note follows.

```yaml
molbio-kind: part
part-level: Module A
part-role: reference
level-slot: input
assembly-system: Example system
```

An example level note follows.

```yaml
molbio-kind: assembly-level
assembly-level: Module A
assembly-system: Example system
level-slots: [input]
entry-parts:
  - "[[Example part]]"
```

## Frontmatter schema

An example stock note follows.

```markdown
---
molbio-kind: inventory
id: EXAMPLE-STOCK-01
name: Example plasmid stock
kind: plasmid-stock
status: in-stock
freezer: Freezer A
shelf: Shelf B
box: Box C
well: C7
amount: 50 uL
concentration: 100 ng/uL
plasmid-path: "[[Example plasmid]]"
barcode: EXAMPLE-01
---

# Example plasmid stock
```

### Field reference

| Field | Meaning |
| --- | --- |
| `molbio-kind` | Set to `inventory` to declare a stock note. |
| `id` | Stable stock ID. The filename without its extension is the fallback. |
| `name` | Display name. The stock ID is the fallback. |
| `kind` | Item kind. Defaults to `other`. |
| `status` | Stock status. Defaults to `in-stock`. |
| `freezer`, `shelf`, `box`, `well` | Storage location. Each field is optional. |
| `locationNotes` | Additional storage details. |
| `amount`, `concentration` | Quantity and concentration, such as `50 uL` and `100 ng/uL`. |
| `sequence` | Sequence for an oligo record. |
| `barcode` | Barcode text used for labels and claim checks. |
| `expiry` | Expiry date in `YYYY-MM-DD` format. |
| `createdAt`, `updatedAt` | Registration and update times that MolBio records. |
| `derivativeOf` | ID or vault path of the parent stock. |
| `plasmid-path` | Link to the plasmid note for a plasmid stock. |
| `notes`, `tags` | Free-text notes and a list of tags. |

## Location model

Use `freezer` for the main storage location, `shelf` for a shelf or drawer,
`box` for a container, and `well` for the position in that container.
MolBio also reads these fields inside a `location` mapping, with
`location.notes` for additional storage details.

## Status lifecycle

| Status | Meaning |
| --- | --- |
| `in-stock` | The item is available. |
| `low` | The amount is low. |
| `depleted` | The stock has run out. |
| `archived` | The record stays in the vault for reference. |
| `lost` | The stock's whereabouts are unknown. |
| `needs-review` | Check the record before using it. |

## The Inventory base

Run **MolBio: Notebook: Create starter Bases** to create
`MolBio Bases/Inventory.base`. Its views include **All inventory**,
**By location**, **Low stock**, **Plasmid stocks**, and **Recent registrations**.

## Linking plasmid stocks to plasmid notes

In the Inventory form, choose the linked plasmid when you register or edit a
stock. MolBio saves the link as `plasmid-path` and maintains the
`inventory-stocks` list in the plasmid note. The import column for the same
link is `plasmidPath`.

The MCP tool `molbio_inventory_drift_report_build` reports missing plasmid
notes, stocks without a plasmid link, and stock lists that disagree with
the stock notes.

## Customizing table columns, filters, and saved views

The Inventory table stores column layouts per item kind (including **All**) so
oligos can show sequences, antibodies can show custom host-species properties,
and plasmid stocks can keep linked plasmids visible without crowding other kinds.

### Columns, resizing, and pinning

- Open **Columns…** to show or hide built-in columns, additional stock fields
  (`vendor`, `catalog`, `lot`, `owner`, `storageTemp`, `biosafety`,
  `receivedAt`, `openedAt`, `freezeThawCount`, `sequence`, `barcode`, and more),
  and custom frontmatter properties discovered across your stock notes.
- Rename column headers for display without changing underlying frontmatter
  keys, reorder columns, resize column widths, pin up to four columns on the
  left edge while scrolling horizontally, or select **Reset** to restore the
  default layout for the active kind.
- Each property in the column picker shows its completeness coverage across the
  active scope, with one-click triage to filter directly to items missing a
  value.

### Structured filters and saved views

- Combine free-text search and kind/status/location dropdowns with typed filter
  pills (`contains`, `equals`, `is empty`, `is populated`, `>`, `<`, `before`,
  and `after`).
- Numeric and quantity filters understand units (such as `500 uL` compared with
  `1 mL`, or `-80°C` temperatures), and date filters accept both strict
  `YYYY-MM-DD` dates and relative offsets (`today`, `yesterday`, `tomorrow`,
  `+30d`, `-2w`, `+3m`).
- Save any filter, sort, and column configuration as a local **Saved view** to
  reopen recurring subsets (for example, low-stock oligos or items missing lot
  numbers) in one click. Saved views are stored locally in MolBio settings.
- A view saved without its columns keeps its sort order. If the sort column
  is hidden, look for **Sorted by** beside the filters. Select **×** to sort
  by name again. Your saved view stays as it was until you save the change.
- If another window changes the same view, **Revert** loads the latest
  settings. To keep your edits, save a new view or choose **Save** and
  confirm **Overwrite**. If the view changes again during confirmation,
  review it again before saving.
- If saving takes more than ten seconds, **Cancel** or **Escape** closes the
  prompt. The save can still finish. Check the view list before trying again.

### Custom properties and CSV export

- In the **Register new item** and **Update** forms, add, edit, or remove custom
  frontmatter properties directly alongside built-in stock fields. Reserved,
  managed, and privacy frontmatter keys cannot be overwritten as custom
  properties.
- Export the current table as CSV in either **Current view** mode (matching the
  active columns, order, and display labels, with stock IDs included) or
  **Round-trip** mode (canonical columns plus raw custom property keys ready for
  re-import).

## Common workflows

### Register a new tube

1. Run **MolBio: Library: Inventory**.
2. Select **Register new item** or a registration option in an empty registry.
3. Fill in the form.
4. Select **Save inventory item**. MolBio creates the note under `Inventory/`.

In a team vault, use **Send for review** and apply the request on the hub.
[Register a stock in a team vault](team-inventory-workflow.md#register-a-stock-or-change-its-details)

### Find an oligo by sequence

Store the oligo sequence in `sequence`. To find oligo notes containing a
sequence fragment, enter `[molbio-kind:inventory] [kind:oligo] [sequence:/ACGT/]`
in Obsidian Search and replace `ACGT` with the fragment.
[Obsidian Search](https://obsidian.md/help/plugins/search#search-properties)

### Generate a low-stock report

Open **Low stock** in the Inventory base to see items marked `low` or
`depleted`. An MCP client can read the same status groups from the
`needsRestock` result of `molbio_inventory_index_build`.

### Track strain genealogy

Set `derivativeOf` to the parent stock's ID or vault path.

```yaml
molbio-kind: inventory
id: EXAMPLE-STRAIN-B
kind: strain
name: Example strain B
derivativeOf: EXAMPLE-STRAIN-A
```

## Bulk import from CSV or spreadsheets

1. Run **MolBio: Import: Inventory table (bulk)…**.
2. Paste a table or choose a CSV, TSV, delimited text, or `.xlsx` file.
3. For a workbook, select the worksheet and identify the **Header row**.
   Review the workbook notices. Include hidden rows or columns only if they
   contain data you intend to import.
4. Select **Preview**. Use **Adjust column mapping…** to assign headers that
   MolBio does not recognize, or map extra spreadsheet columns to custom
   frontmatter properties with an explicit type (`text` by default to preserve
   leading zeros and scientific-looking IDs such as `00123` or `1E4`, or
   `number`, `boolean`, `date`, or `list`). Save recurring column layouts as
   local **Saved import mappings** to reuse across vendor sheets. Review ignored
   columns and fix barcode or well conflicts before saving.
5. Select **Import *N* valid rows →**, where *N* is the number of valid rows. Check the result for saved and skipped rows.

### Supported columns

Header matching ignores case and treats underscores and hyphens as spaces.
The table lists common fields and aliases. Use the column mapping form to
see the other fields.

| Column | Example aliases |
| --- | --- |
| `name` (required) | `Item Name`, `Label` |
| `id` | `Item ID`, `Identifier` |
| `kind` | `Type`, `Category` |
| `status` | `State` |
| `amount` | `Volume`, `Quantity` |
| `unit` | `Units` |
| `concentration` | `Conc` |
| `sequence` | `Oligo Sequence` |
| `freezer` | `Freezer Location` |
| `shelf` | `Drawer`, `Rack` |
| `box` | `Container` |
| `well` | `Position`, `Slot` |
| `barcode` | `Bar Code` |
| `expiry` | `Expiration Date` |
| `plasmidPath` | `Plasmid Note` |
| `derivativeOf` | `Parent ID` |

### Example CSV

```csv
kind,name,freezer,shelf,box,well,amount,unit
tube,Example Aliquot A,Freezer A,Shelf B,Box C,A1,50,uL
tube,Example Aliquot B,Freezer A,Shelf B,Box C,A2,50,uL
```

### Validation rules

Enter a name for every row. If you enter a kind or status, use one of the
values listed in this guide. You can put the unit with the amount, such as
`50 uL`, or use a separate `unit` column. If you fill in `expiry`, enter a
valid date in `YYYY-MM-DD` format.

Bulk import refuses rows that set a privacy column (such as `private`,
`visibility`, `sensitivity`, or `molbio-private`) to a private or truthy value
so private records are never silently created as public stock notes. Create or
mark private notes directly in Obsidian instead.

### Conflicts

- Review any existing-note collisions in the import preview before saving.
- MolBio checks current barcode and well claims before saving, including
  external edits that occur during large imports. A stock in `depleted` or
  `archived` status releases both claims. A `lost` stock keeps them.
- When a barcode, well, or stock ID is already claimed by a private stock note,
  bridge and MCP conflict messages redact the private stock's ID and vault path.
- A duplicate stock ID within the table is skipped after the first item.
- For the fastest first import, start with an empty vault. When a vault
  already contains notes, or when you assign barcodes or wells, MolBio
  rereads potential owners before saving new claims. This takes longer
  in a large vault.
- Avoid editing stocks during import. In a large first import that assigns
  only IDs, an unreported edit to an earlier row may be detected at the final
  check. Review any reported conflicts before retrying. Best-effort imports
  keep completed rows. Atomic imports attempt to roll back and leave later
  edits intact.
- If the edit form reports that the stock changed, reopen it and review the
  current amount before editing again.

For plate assignments, open **MolBio: Visualize: Plate map…**. Preview the
table and fix repeated column names before you select **Create plate note**.

### Tracking changes and recovering work

Use **Use…** to record the amount removed. MolBio records the transaction in
`Inventory/Transactions/`. To correct a draw in a single-user vault, edit the
current amount and keep the explanation in the note. In a team vault, use
the correction action in Team inventory.
[Correct an accepted change](team-inventory-workflow.md#correct-an-accepted-change)

If a change stops part way, open **Inventory Health** to review the affected
stock and operation journal. **Undo this batch** moves unchanged new import
notes to recoverable trash. For an interrupted box move, **Move recovery**
offers **Finish move** or **Undo move**. Keep the whole vault in your backups, including
`Inventory/Transactions/`, `_molbio/inventory-operations/`, and
`_molbio/inventory-ownership.json`.

## MCP operations

For an MCP client connected to MolBio, use the inventory tools to query live
vault stock, profile properties, manage saved views and import presets, prepare
drafts, and save reviewed imports.
[MCP server README](../mcp-server/README.md)

- `molbio_inventory_query` queries live vault inventory with optional saved-view
  resolution, search, kind/status/location/restock filters, typed multi-pill
  filters, custom-column sorting, pagination, and JSON or CSV output.
- `molbio_inventory_properties_discover` profiles built-in and custom
  frontmatter properties across the live vault, returning completeness coverage,
  detected types, sample values, and top values for low-cardinality fields.
- `molbio_inventory_views_list`, `molbio_inventory_view_save`, and
  `molbio_inventory_view_delete` list, create, update, rename, and delete local
  saved inventory views and saved bulk-import mapping presets using
  `expectedSettingsRevision` compare-and-swap protection. Entries that
  reference private notes are hidden from these operations. A reset removes
  only the entries visible to the agent.
- `molbio_inventory_index_build` builds an inventory index from supplied note
  candidates, and `molbio_inventory_item_lookup` filters a supplied item list.
- `molbio_inventory_item_register`, `molbio_inventory_item_update`, and
  `molbio_inventory_transaction_build` return drafts (including optional stock
  fields and validated `customProperties`).
- `molbio_inventory_bulk_import` previews and saves imports, including
  `customColumns` and `savedMappingId` presets. Pass `dryRun: true` for preview.
  Large previews (>500 rows) return a compact summary with the first 200 items
  per list plus full counts and the exact `previewReceipt` so bridge responses
  stay well within size limits. To commit, enable bridge writes and send the
  reviewed import with `dryRun: false`, its `previewReceipt`, and current
  `expectedRevisions` for any notes you overwrite.
  Keep the reviewed CSV and import result for per-row history. For large imports
  the agent ledger records periodic checkpoints and a final summary with the
  preview fingerprint. Above 500 targets or parents, it keeps the first and last
  50 entries of that list and a checksum of the complete list. A checkpoint
  records progress only. It does not confirm a completed import.
- `molbio_inventory_plasmid_links_build` groups stock by plasmid, and
  `molbio_inventory_drift_report_build` reports link mismatches.

Private and unreadable notes (for example notes marked `private: true`,
`visibility: private`, `sensitivity: private`, `molbio-private: true`, or tagged
`#private`) — as well as stock notes that reference a private note via
`plasmid-path`, `derivativeOf`, link tags, or custom property links — are
excluded before filtering, counting, or profiling in `molbio_inventory_query`
and `molbio_inventory_properties_discover`. Saved views and import presets that
reference private notes are also screened out of `molbio_inventory_views_list`
and view resolution, and `includeCustomProperties` strictly controls which
custom columns appear in both JSON and CSV output.

## Team inventory

Run **MolBio: Team inventory: Open** to set up or open Team inventory. In a
team vault, a member sees a synced stock list and sends requests. The hub
reviews and applies changes. On the hub, **Register new item** and **Update**
send a request for review. [Team inventory](team-inventory-workflow.md)

## Limitations

- SVG barcode labels use Code 39. Enter uppercase A–Z, digits, spaces, or
  `- . $ / + %`.
- If two computers edit the same stock independently, file sync can keep one
  amount even when both computers recorded a transaction. Inventory Health
  can identify competing operations when both journals arrive. Use one writer
  or [team inventory](team-inventory-workflow.md) for shared stock.
- MolBio reports past-expiry stock in the index's `expired` list. Change its
  status yourself when needed.
- Folders shared by two vaults: each vault keeps its own protection records,
  even when both vaults can see the same stock folder. Vault B cannot recognize
  a stock whose declaration was damaged before B ever read it intact.
  B can then accept the same barcode or well. Concurrent writes from different
  vaults are not serialized. Do not move `_molbio/inventory-ownership.json`
  into a shared folder or sync it between independent writers.

## See also

- [Connections Center](connections-center-guide.md)
- [Companion plugins](companion-plugins.md)
- [MCP clients](non-claude-mcp-guide.md)
- [Notebook schema](notebook-schema.md)
