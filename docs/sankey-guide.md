# Operations Sankey

The Operations Sankey diagram shows which artifacts MolBio operations use
and produce. MolBio reads successful events from the operation feed and
recorded events from note activity.

## Open the Sankey

Run **MolBio: Visualize: Operations Sankey** from the command palette. You
can also run **MolBio: Visualize: Provenance timeline**, then click
**View as Sankey**.

## Read the diagram

Follow the links from an input artifact through an operation to its outputs.
A later operation can use an earlier output as its input. Link width represents
the number of times the connection appears in the filtered events. Link
color identifies the operation kind.

## Filter events

Use the filter bar to narrow the diagram. In a short window, click **Filters**
to show it.

- **Range** sets the inclusive start and end dates.
- **Min flow** hides links with a count below the selected value.
- **Kinds** selects which operation kinds to include.
- **Root** shows the selected artifact and its upstream and downstream connections.

MolBio saves the filters per vault. Click **Reset filters** to clear them.

## Inspect an event

Select a node or link to see the events that contributed to it. Use **Open note**
in the artifact details to open its source note. Press Cmd+L on macOS or Ctrl+L
on Windows and Linux to toggle the node list.

## Empty diagram

If your diagram is empty, check the filters. If your vault has no recorded
events, run an operation such as a restriction digest and reopen the diagram.

## MCP and HTTP

Call `molbio_sankey_operations_build` or
`POST /operations/sankey_operations_build` with an `events` array. Each event
includes `timestamp`, `operation`, `inputs`, and `outputs`. It can also include
`kind` and `notePath`.

Optional filters are `fromDate`, `toDate`, `kinds`, `minWeight`, and
`rootArtifactId`. The response contains `nodes`, `links`, `columnCount`, and
`range`. The operation reads events supplied in the request.

## Related views

- [Connections Center](connections-center-guide.md)
- [MCP tool reference](../mcp-server/README.md)
