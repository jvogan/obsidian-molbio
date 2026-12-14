# Templater integration

Use the starter templates to create plasmid notes, operation reports, and
research day notes with MolBio properties and links.

## Template files

| File in `templates/` | What it adds |
| --- | --- |
| `plasmid-construct.md.template` | Construct properties, an optional parent link, and a plasmid block. |
| `operation-report.md.template` | Operation, status, run date, and an optional target link. |
| `research-day.md.template` | A daily log with goals, tasks, and linked reports. |

## Install the templates

1. Install and enable Templater in Obsidian's **Community plugins** settings.
2. In Templater, set **Template folder location** to your vault's template folder.
3. Copy the files from the repository's `templates/` folder into that folder.
   Remove the `.template` suffix from each copy so its name ends in `.md`.

## Write your own prompts

Use `<% tp.date.now("YYYY-MM-DD") %>` for a date and `<% tp.file.title %>`
for the note title. Use `tp.system.suggester` for a fixed list of values
and `tp.system.prompt` for free text. Quote free-text property values with
`JSON.stringify` so Templater emits valid YAML.

```yaml
summary: <% JSON.stringify(await tp.system.prompt("Summary")) %>
created-on: <% JSON.stringify(`[[${tp.date.now("YYYY-MM-DD")}]]`) %>
```

To choose a value from an answer, run JavaScript in a `<%* %>` block:

```text
<%* if (await tp.system.prompt("Is this a primer note? (y/n)", "n") === "y") { tR += "molbio-kind: primer-library"; } else { tR += "molbio-kind: plasmid"; } -%>
```

## MolBio properties

The construct template sets `molbio-kind: plasmid` and prompts for
`molbio-topology` and `molbio-length`. It records a parent when you supply
one. Set the topology and length in the plasmid block to match the source.

The operation-report template sets `molbio-kind: operation-report`. The
`operation_status` prompt offers `succeeded`, `warning`, and `failed`.
When you supply a target note, the template writes `target` and
`molbio-parent-notes`.

## Daily Notes

Use a date link in the form `[[YYYY-MM-DD]]`. The research day template
contains a Dataview query that lists operation reports with an incoming link
to that date.

## Tasks

The templates include Markdown checkboxes, some with dates and tags.
The research day template lists open tasks due before tomorrow with this query.

```tasks
not done
due before <% tp.date.now("YYYY-MM-DD", 1) %>
group by tag
short mode
```

## Check a custom template

1. Apply the template to a note and check that Obsidian displays the Properties.
2. If you use Bases, open the relevant view and check that the note appears.
   Compare its `molbio-kind` with the view filter.
3. If you use Tasks, check that the query includes the rendered checkboxes.

The plasmid template uses a timestamp in `molbio_id`. Assign distinct IDs
if collaborators create records at the same minute.

## See also

- [Tasks and Calendar integration](tasks-calendar-integration.md)
- [Companion plugins](companion-plugins.md)
- [Notebook schema](notebook-schema.md)
- [Templater settings](https://silentvoid13.github.io/Templater/settings.html)
