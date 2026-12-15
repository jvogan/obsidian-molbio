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
   MolBio does not recognize. Review ignored columns and fix barcode or well
   conflicts before saving.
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

### Conflicts

- Review any existing-note collisions in the import preview before saving.
- MolBio checks current barcode and well claims before saving. A stock in
  `depleted` or `archived` status releases both claims. A `lost` stock
  keeps them.
- A duplicate stock ID within the table is skipped after the first item.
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

For an MCP client connected to MolBio, use the inventory tools to query the
registry, prepare drafts, and save reviewed imports.
[MCP server README](../mcp-server/README.md)

- `molbio_inventory_index_build` builds the inventory index.
- `molbio_inventory_item_lookup` filters a supplied item list.
- `molbio_inventory_item_register`, `molbio_inventory_item_update`, and
  `molbio_inventory_transaction_build` return drafts.
- `molbio_inventory_bulk_import` previews and saves imports. Pass
  `dryRun: true` for preview. To commit, enable bridge writes and send the
  reviewed import with `dryRun: false`, its `previewReceipt`, and current
  `expectedRevisions` for any notes you overwrite.
- `molbio_inventory_plasmid_links_build` groups stock by plasmid.
- `molbio_inventory_drift_report_build` reports link mismatches.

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
