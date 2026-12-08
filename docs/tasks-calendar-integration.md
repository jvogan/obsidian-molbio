# Tasks and Calendar integration

MolBio operation reports contain task checkboxes and dates. Tasks reads the
checkboxes and optional due dates. Add a daily note link to a report to find
it under **Backlinks** when you open that date in Calendar.

## Report fields

The report's review section includes `- Run on: YYYY-MM-DD`. The date
comes from the operation's creation date. Each next action becomes a
Markdown checkbox. When MolBio assigns a due date, it adds `📅 YYYY-MM-DD`.

## Due dates

MolBio reads the action text and uses the first matching rule in this order.
Offsets are in days after the report date.

| Action text | Days |
| --- | --- |
| Overnight, colony pick, or pick colonies | 1 |
| Sequence, sequencing, or Sanger | 3 |
| Verify or verification | 2 |
| Digest, ligation, transform, or transformation | 1 |
| Miniprep, midiprep, or maxiprep | 2 |
| PCR, culture, or inoculate | 1 |
| Review or open the source note | No due date |
| Other action on a `sanger-verification` report | 2 |
| Other action | No due date |

## Tasks queries

Add a `tasks` block to a note. This example lists open report tasks due
today or earlier. Replace `MolBio Reports` if you use a different report folder.

```tasks
not done
path includes MolBio Reports
due on or before today
```

The research day template also contains a Tasks query for open tasks due
before tomorrow. [Templater integration](templater-integration.md)

## Calendar and Daily Notes

1. Enable **Daily notes** and use `YYYY-MM-DD` as its date format.
2. In the report, add a link to the daily note using `[[YYYY-MM-DD]]`.
3. In Calendar, select the date to open its daily note.
4. Open **Backlinks** to find the linked report.

The research day template includes a Dataview query for operation reports
with an incoming link to the daily note.

## Dataview queries

Generated reports store `created`, `operation`, and `molbio-operation-status`.
List those properties in a Dataview note. Replace `MolBio Reports` if you
use a different report folder.

```dataview
TABLE WITHOUT ID
  file.link AS "Report",
  operation AS "Operation",
  molbio-operation-status AS "Status",
  created AS "Date"
FROM "MolBio Reports"
WHERE molbio-kind = "operation-report"
SORT created DESC
```

## Bases

Run **MolBio: Notebook: Create starter Bases** and open
`MolBio Bases/Operation Reports.base` to browse operation reports.

## Verify the links

1. Open an operation report and check the **Run on** date and the next actions.
2. Open the daily note with that date and check **Backlinks** for the report.
3. Check the Tasks query for open actions that match its folder and date filters.

## See also

- [Companion plugins](companion-plugins.md)
- [Notebook schema](notebook-schema.md)
- [Tasks query filters](https://publish.obsidian.md/tasks/Queries/Filters)
