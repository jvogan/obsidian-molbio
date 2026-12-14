# Notion add-on

The Notion add-on is optional. Set up a team hub in MolBio before you connect
Notion. [Set up the team hub](team-inventory-workflow.md#set-up-the-team-hub)

## What the add-on does

Teammates can request a stock change through a Notion queue. The team hub
previews and applies requests and can publish accepted stock to Notion.
Use the team record for current amounts. A Notion inventory row shows a
published copy.

## What you need

- A Notion workspace and a parent page for the team database.
- An internal Notion integration token or an MCP client that already has a
  Notion connection.
- An admin at the MolBio team hub to select the team's request queue.

## Two ways to connect

With a direct connection, MolBio stores the integration token in Obsidian's
secure storage and calls Notion itself. Use the dashboard to preview intake
and publication and review uncertain writes.

With a connected agent, your MCP client calls Notion through its own connection
and reports the results to MolBio. The agent can stage requests for review,
write a confirmation for an accepted row, and run a publication task. MolBio
checks the property types the agent reports. The agent handles each
confirmation separately. A trusted Notion host credential can attribute a
request to any mapped teammate, so issue it only to a client you trust to
report the creator accurately.

## Set up

### Connect the team hub directly

1. In Notion, create an internal integration and share the parent page with it.
   [Notion authorization](https://developers.notion.com/guides/authorization/overview)
2. On the team hub, open the **Notion** tab in Team inventory.
3. Expand **Connect a Notion integration for direct actions (advanced)**.
4. Enter the token in **Notion integration token** and the page ID in
   **Parent page ID**. Keep the token out of the vault.
5. To restrict the connection to a known identity, enter its IDs under
   **Expected identity (optional)**.
6. Select **Connect**.
7. Select **Create or check databases**.
8. Select **Use this request source as the team queue**.

Setup creates **MolBio Team Workspace**. Team inventory uses **MolBio
Inventory Requests** for the queue and **MolBio Inventory** for published
stock. Keep their property names and the queue's **Not started** and **Done**
status options as set up.

If setup stops part way, recover it through the mappings form.

1. In Notion, find the IDs of the queue and inventory data sources that setup
   created.
2. On the **Notion** tab, expand **Map existing databases after an interrupted
   setup (advanced)**.
3. In **Reviewed mappings**, enter `inventory-requests = <data source ID>`
   for the queue and `inventory = <data source ID>` for published stock. Put
   each mapping on its own line.
4. Select **Map reviewed databases**.

### Connect the team hub through a connected agent

1. Run **MolBio: Team inventory: Copy new trusted Notion host credential
   path** on the hub.
2. Set `MOLBIO_TEAM_TOKEN_FILE` to the copied path in the client's MolBio MCP
   configuration. [MCP server README](../mcp-server/README.md)
3. On the **Notion** tab, under **Details**, enter **Parent page ID for team
   hub setup**.
4. Select **Copy connection or setup task** and give the task to the client
   that has the Notion connection.
5. After the client reports the data sources, select **Use this request
   source as the team queue**.

### Map Notion people to teammates

MolBio matches a row's **Created by** identity to a teammate's credential.
A row added in Notion carries the creator's Notion user ID. A row sent by a
member's direct integration carries the integration's identity. To identify
each member separately, give each member computer its own integration.

To find the identity, have the person or member computer add a row. Then call
`molbio_team_inventory` with `{"action":"notion","input":{"action":"browse"}}`
and read the row's `creatorId`.

1. On the hub, open **Access → For agents: credentials and connection details**.
2. Under **Create a credential**, enter a **Name** and **Credential ID** and
   select a **Role**. Use the requester role for someone who sends requests.
3. Enter each ID on its own line in **Notion user IDs (optional)**.
4. Select **Create credential file**.

### Connect a member computer

After the hub admin selects the team queue, share **MolBio Team Workspace**
with the member's integration in Notion.

1. On the member computer, open the **Notion** tab in Team inventory.
2. Expand **Connect a Notion integration for direct actions (advanced)**.
3. Enter the member's token in **Notion integration token**. Leave **Parent
   page ID** empty.
4. Select **Connect**.
5. Select **Bind to the team's request queue**.

For a member's connected agent, use **MolBio: Team inventory: Copy new trusted
member host credential path** and **Copy connection or setup task**.

## The request queue, day to day

### Add a request

Use **Request a change** on the member's **Requests** tab, or add a row to
**MolBio Inventory Requests** in Notion. On a member using a direct
connection, select **Send to team queue** after entering the amount and
reason. With a connected agent, select **Copy request task**.

| Property | What to enter |
| --- | --- |
| Name | A title for the request |
| Request ID | An ID unique to this request |
| Item ID | The ID in the stock note |
| Status | `Not started` |
| Intent | `delta` to use or restock, or `absolute` to set an exact amount |
| Amount | A signed change for `delta`, such as `-5 µL`, or the target amount for `absolute` |
| Reason | Why you need the change |
| Expected Revision | Required for `absolute`. Submit through MolBio to fill it in. |
| Result, Applied Revision | Leave empty for the hub to fill in. |

Repeated request IDs require review. An accepted row keeps its request ID
even if you archive the page. Have the row's creator make any edits. MolBio
holds a row when Notion reports a different last editor.

### Preview and accept on the team hub

1. On the **Notion** tab, find **Request intake**.
2. Select **Preview intake**.
3. Review the requested changes. **Ready** rows pass the preview checks, and
   **Needs review** rows show a reason, such as insufficient stock, a unit
   mismatch, or a missing creator mapping.
4. Select **Accept previewed requests**.

MolBio rechecks the Notion queue before it applies the requests. If the queue
changed, preview again. Read **Intake results** to see which requests were
accepted and which need attention. For a connected agent, select **Copy task
to stage requests for review** and review the staged requests on the
**Requests** tab.

### What a row shows afterwards

On the direct connection, an accepted row shows **Done**, the confirmation
in **Result**, and the new stock revision in **Applied Revision**. A
[declined request](team-inventory-workflow.md#decline-a-request) shows
**Done** and the reason in **Result** after the next accepted sync. Rows that
need review stay open. With a connected agent, use **Acknowledge an accepted
request in Notion** and **Copy acknowledgement task** to confirm an accepted
row. Declined rows stay open.

## When a confirmation cannot be written

The applied change stays in **History** even if its Notion confirmation still
needs attention. On the direct connection, the next accepted sync reads the row
before retrying a confirmation. If the row changed, MolBio holds the
confirmation for review instead of replacing the edit.

1. Open **Uncertain Notion writes** and select **Check uncertain writes**.
2. Open the affected row in Notion.
3. If the row already shows the right confirmation, select **Confirm the
   matching row** when offered.
4. If the row changed, choose **Write it again** to replace its status and
   result, or **Stop trying** to leave the row as it stands.

For an HTTP `401` response, check the integration token. For `403`, check
the integration's **Update content** capability.

## Publishing inventory to Notion

The hub publishes accepted stock records to **MolBio Inventory**, including
the amount, location, and barcode. Notion owns the **Status** property.
MolBio excludes private stock and pauses publishing while a stock note needs
review. [Review outside changes](team-inventory-workflow.md#when-a-stock-note-changes-outside-team-inventory)

1. On the hub's **Notion** tab, under **Publish accepted stock**, select
   **Preview publication**.
2. Review the changes and conflicts. Check which pages are scheduled to move
   to Notion's trash.
3. Select **Publish this preview**.

If accepted stock changes after the preview, preview again. If a write's
outcome is uncertain, **Check uncertain writes** reads the affected pages
from Notion. Check the listed pages. For a matching creation, select
**Confirm this row** when offered. For an uncertain update or archive,
select **Retire after review** after checking the page, then preview again.

For a connected agent, use **Copy accepted-stock publication task** and review
its preview before publishing.

On a direct connection, you can bring a stock's **Status** back to MolBio.
Under **Status from Notion**, select **Review status changes**. After checking
the stock and the proposed status, select **Apply status** for that row.

## When Notion no longer returns a published page

MolBio pauses publication and shows the stock ID and the Notion page ID if a
published page is missing or its identity conflicts with the recorded page.

1. In Notion, look up the page and check the integration's access.
2. To keep the page, restore it from trash or restore access as needed, then
   preview again.
3. To stop tracking the page, select **Retire this reference…** after checking
   it in Notion.
4. Select the confirmation, enter a reason if useful, and select **Retire
   reference**.
5. Select **Preview publication**. Review any replacement page before
   publishing.

## Limits

- A Notion edit can occur between MolBio's final read and its write. Review
  unexpected changes in Notion before publishing again.
- Notion reports the last editor. If the creator edits the row after another
  person does, MolBio sees the creator as the last editor.
- A request may still need review on the hub if a stock note changed outside
  Team inventory, even if intake showed **Ready**.
- An approved member uses the shared-folder request form even when the team
  also has a Notion queue. [Add a member computer](team-inventory-workflow.md#add-a-member-computer)

## Commands and actions

MCP clients use `molbio_team_inventory` with the outer action `notion` and
a nested Notion action. Enable bridge writes for those calls. To preview
intake, send `{"action":"notion","input":{"action":"sync-requests","input":{"apply":false}}}`.
For actions that report results from a connected agent, get a single-use
challenge with `notion-challenge`. [Team inventory MCP actions](../mcp-server/README.md#team-inventory-molbio_team_inventory)

## Notion's own documentation

- [Connections and tokens](https://developers.notion.com/guides/connections-and-tokens/overview)
- [Authorization](https://developers.notion.com/guides/authorization/overview)
- [Delete and restore content](https://www.notion.com/help/duplicate-delete-and-restore-content)
