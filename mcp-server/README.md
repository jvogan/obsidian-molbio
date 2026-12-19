# MolBio MCP server

An MCP (Model Context Protocol) server for the **MolBio** plugin for Obsidian. It wraps the plugin's local HTTP bridge so MCP clients such as Claude Desktop, Claude Code, Codex, Antigravity, Gemini CLI, Grok Build, and Muse Code can read and work with the plasmids, notebook records, and inventory in your vault as tools.

---

## Prerequisites

1. **Obsidian** is running with the **MolBio** plugin installed and enabled.
2. The MolBio HTTP bridge is enabled in Obsidian settings on `127.0.0.1:7474`.
3. Bridge writes are disabled by default. Turn on **Allow write access via HTTP bridge** only if you want MCP clients to modify vault data.
4. **Node.js 26 or later** is available on the machine running the MCP server.

Verify the bridge is reachable:

```bash
TOKEN_FILE="${TMPDIR:-/tmp}/obsidian-molbio-$(id -u)/bridge-7474.token"
printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '\r\n' < "$TOKEN_FILE")" | curl --config - \
  http://127.0.0.1:7474/health
```

---

## Installation

```bash
cd mcp-server
npm ci
```

The lockfile in this directory pins the MCP SDK and Undici. Run `npm ci` from
`mcp-server` after a fresh clone or an update to the lockfile, then start the
server.

---

## Running the server

```bash
node molbio-mcp.js
```

The server reads JSON-RPC from stdin, writes tool responses to stdout, and sends diagnostics to stderr.

### Team inventory (`molbio_team_inventory`)

For a team inventory, set `MOLBIO_TEAM_TOKEN_FILE` to the local credential file
that a **Team inventory: Copy new … credential path** command or the dashboard's
**Access** tab created (under **For agents: credentials and connection
details**). On macOS/Linux MolBio requests mode `0600` when creating the file,
and the MCP loader checks its owner and rejects group/other permission bits.
The tool sends that credential in
addition to bridge authentication. Only the credential decides who the caller
is; an actor or role in a payload grants nothing. Stock changes are made by the
team hub. Never place the credential file inside the vault
or the repository. [The team inventory guide](https://github.com/jvogan/obsidian-molbio/blob/main/docs/team-inventory-workflow.md)
explains roles, requests and recovery.

On Windows, Node does not enforce or validate an equivalent owner-only ACL;
MolBio relies on the file/folder DACL, typically inherited, without verifying
it. Do not use Team inventory in a shared or untrusted multi-user Windows
installation.

The tool takes `action` and an `input` object.

Read-only actions work with bridge writes off:

- `status`: no input. Without a team credential it returns the mode, the team,
  whether the computer can operate, the counts and a general problem sentence;
  any valid credential adds the caller's own ID and role; an admin credential
  adds the teammates and the full problem text. In a vault that has never used
  team inventory it returns mode `single` and opens nothing, so no private state
  folder is created; a credential sent with that call answers 403.
- `list`: no input.
- `preview`: `{requestId}`. Returns the plan and the review token for `apply`.
- `compare`: `{path}`, a stock note path or ID.
- `fork-resolutions`: no input.
- `accepted-snapshot`: no input.
- `list-join-requests` (admin): no input. Lists each member computer waiting to
  join through the shared folder: `deviceId`, `displayName`, `fingerprint` (the
  join code), `createdAt`, and `replacesApprovedKey` when that computer is
  already approved with another join code.

Changing actions need bridge writes on:

- `submit`: `{requestId, command}`. `command` is `{kind: "use" | "restock", path, amountDelta, reason}`,
  `{kind: "edit", path, patch, reviewedRevision, reason, correctsRequestId?}` or `{kind: "register", item, reason}`.
  `path` must be a stock note in the vault; a use, restock or edit that names any other note answers 400.
- `apply`: `{requestId, token}`, with the token from `preview`.
- `decline`: `{requestId, reason}`, a reason of 1 to 300 characters. Operator or admin, on the team hub.
- `recover`: no input. Recovers interrupted requests.
- `resolve`: `{requestId, path, action: "adopt" | "revert", reviewedRevision, backupRevision?, reason}`.
  `adopt` keeps the change made outside Team inventory; `revert` restores the recorded version.
- `acknowledge-fork`: `{requestId, path, operationIds, reviewedRevision, reason}`.
- `notion-challenge`: no input. Returns a single-use challenge for a trusted host credential.
- `notion`: `{action, input}`. Operator actions on the team hub include `sync-requests` (`{apply: false}` previews
  and writes nothing), `rewrite-acknowledgement` `{requestId, acknowledgeChanged: true}`,
  `abandon-acknowledgement` `{requestId, acknowledgeUncertain: true}` and
  `retire-published-reference` `{molbioId, pageId, acknowledgeUnknown: true, reason?}`.

Admin only (changing):

- `issue-principal`: a credential request (`id`, `displayName`, `role`, optional `notionCreatorIds` and
  `notionHost`). Returns a private file path, never the token.
- `revoke-principal`: `{id}`.
- `set-notion-queue`: `{notionQueueUrl}`.
- `enrollment-review`: no input. Lists stock notes from interrupted setup.
- `enrollment-resolve`: `{path, reviewedRevision, reason}`.
- `persistence`: `{action: "review" | "repair" | "review-evidence" | "repair-evidence", input}`.
- `memory`: `{action: "status" | "recover" | "revoke", input: {output, expectedGeneration?}}`.
- `approve-device`: `{deviceId, fingerprint}`. Approves a member computer.
  `fingerprint` is the join code that a person compared with the person at that
  computer; a join file with another code answers 409. An agent never compares
  the code itself.
- `refuse-device`: `{deviceId, fingerprint}`. Refuses a member computer's join
  request; `fingerprint` is the join code the request showed, and another code
  answers 409.
- `remove-device`: `{deviceId}`. Removes an approved member computer and declines
  its waiting requests; `declined` lists their request IDs.

A failed action reports one of four answers: 400 `TEAM_INVENTORY_BAD_REQUEST`
(malformed input), 403 `TEAM_INVENTORY_FORBIDDEN` (no credential, a revoked one,
or a role that may not do this), 409 `TEAM_INVENTORY_REVIEW_REQUIRED` (the team
hub refused the change for review) or 500 `TEAM_INVENTORY_INTERNAL` (an
unexpected error; the detail is in the team hub's developer console).
`decline` answers 400 for a missing or overlong reason and 409 for an accepted,
interrupted or unknown request; declining a request that is already declined
returns it unchanged.

Turning team inventory off, leaving it, ending a team whose hub is lost, putting
the team file back, removing an old team file and reconnecting as the team hub
are not available through the tool: they run only in the Team inventory window
on that computer, and the bridge answers 403. Asking to join, asking again,
sending a request through the shared folder, a member's own request list,
listing approved member computers and joining a new team are in the Team
inventory window only; the tool has no action for them.

### Custom bridge URL

If you changed the bridge port in Obsidian:

```bash
MOLBIO_BRIDGE_URL=http://127.0.0.1:8080 node molbio-mcp.js
```

`MOLBIO_BRIDGE_URL` must point at `http://localhost`, `http://127.0.0.1`, or
`http://[::1]` by default. Remote bridge URLs require the explicit
`MOLBIO_ALLOW_REMOTE_BRIDGE=1` override, must use `https://`, and must also
provide `MOLBIO_BRIDGE_TOKEN` or an explicit absolute
`MOLBIO_BRIDGE_TOKEN_FILE`; the loopback default token file is never consulted
for a remote origin. Redirects are followed only for GET/HEAD within the same
origin and protocol, so a bridge cannot downgrade, forward its bearer token to
another host, or redirect a mutation.

### Bridge authentication

The plugin generates a new 256-bit bearer token after every successful bridge
start, writes it to a runtime file, and removes its own file when the bridge
stops. The path defaults to the OS temporary directory. On macOS/Linux the file
is created with mode `0600`, and MCP rejects group/other permission bits. Ensure
the resolved default and any explicit `MOLBIO_BRIDGE_TOKEN_FILE` override are
protected absolute paths outside the vault and repository. On Windows, Node
does not validate an equivalent ACL and MolBio relies on the file/folder DACL,
typically inherited, without verifying it; the bridge and Team inventory are
unsupported in shared or untrusted multi-user Windows installations. The MCP
process derives
the default file path from `MOLBIO_BRIDGE_URL` and rereads it for every loopback
request, so token rotation is automatic and requires no secret in MCP configuration.
For HTTPS URLs the implicit default port is `443` (HTTP uses `80`). Remote URLs
never use this derived fallback.

The default file is:

```text
<os.tmpdir()>/obsidian-molbio-<numeric-user-id>/bridge-<port>.token   # macOS and Linux
<os.tmpdir()>/obsidian-molbio-user/bridge-<port>.token                # Windows
```

If Obsidian and the MCP process use different temporary directories, launch
both with the same absolute `MOLBIO_BRIDGE_TOKEN_FILE` path. Do not put the file
in this repository, a vault note, `.env`, or synced storage. As a session-only
fallback, `MOLBIO_BRIDGE_TOKEN` may contain the current 43-character token, but
it stops working on the next bridge restart and should not be persisted in MCP
client configuration.

### Safe concurrent edits

`molbio_read_plasmid` returns a content-addressed `revision` (`sha256:` plus
64 hexadecimal characters). The plasmid mutation tools that rewrite an
existing note (`rename/delete_plasmid`, feature add/edit/delete, feature
nudges/strand reversal/duplication, `rotate_origin`, `sequence_edit`,
`apply_model_sequence_proposal`, and
`repair_duplicate_feature_ids`) require `expectedRevision`. Pass that value on
a later mutation of the same note. Missing revisions return `428 REVISION_REQUIRED`;
stale revisions return 409. The duplicate-feature repair tool requires the validator and changes only the affected `id:` scalars; it never silently
repairs a normal read. The proxy forwards the validator as the HTTP
`If-Match` header and removes the transport-only field from the JSON body. A
stale value fails closed with `REVISION_CONFLICT`; MCP preserves the bounded
`expectedRevision`, `currentRevision`, `source`, and `target` fields in the
structured error result so the caller can re-read the right note and retry.
The raw-note endpoint also exposes the same value as a strong `ETag`. Quoted
ETags are accepted, while weak `W/` validators and wildcards are rejected.

Primer library saves update the YAML `primers:` list and record add and delete
actions in the library's Activity callout. The rest of the note body, including
old generated tables, is preserved. New libraries include the list and a
`molbio-primers` rendered view. YAML takes precedence when present, and the
library UI can read Markdown-only libraries until their first YAML save.

Collection mutations whose backing state has a single revision also
require `expectedRevision`: primer add/delete and custom restriction-enzyme
or saved enzyme-set save/delete use the `Primers.md` or plugin-settings
revision returned by their corresponding list tool. Primer addition may omit
it only to create a missing library; existence is checked under the write lock. For primers, call
`molbio_list_primers` with `includeRevision: true`; the restriction inventory
tools include their revision in the normal object response. Read, analysis,
import, create-new-note, and other routes do not advertise a top-level
`expectedRevision`. If a caller supplies one anyway, the MCP proxy rejects the
call locally with `UNSUPPORTED_REVISION` and does not contact the bridge.
`molbio_ligate` is the deliberate two-source exception:
compare-and-swap values belong inside the request objects as
`backbone.expectedRevision` and `insert.expectedRevision`. Both are required;
a missing one returns `428 REVISION_REQUIRED`.

Registered operation aliases with a declared source CAS policy
(`molbio_canvas_strategy_emit`) and `molbio_run_operation` advertise the
transport-level validator. An operation without CAS support must reject that
validator explicitly; the MCP proxy never treats an unsupported operation
revision as a silently ignored field. Bridge error results are bounded and
allowlisted, so auth headers, tokens, and unrelated response fields are not
echoed to MCP clients.

`molbio_inventory_item_update` is a payload-level exception. It
is a source-preserving pure builder, so its required `expectedRevision` stays
inside the operation JSON and is checked against the complete supplied
`source`; the proxy does not reinterpret that field as HTTP `If-Match`.

Both source notes are re-read and checked while the bridge holds their
per-note mutation locks; a stale backbone or insert returns
`REVISION_CONFLICT` with `source` set to the changed side and no output note is
created. A global `If-Match`/top-level `expectedRevision` is rejected for this
two-source route because one validator cannot unambiguously protect both
parents.

---

## Registering with MCP clients

### Claude Code CLI

```bash
claude mcp add molbio -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

Custom bridge URL:

```bash
claude mcp add molbio -e MOLBIO_BRIDGE_URL=http://127.0.0.1:7474 -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

### Claude Desktop

Add this block inside `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "molbio": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474"
      }
    }
  }
}
```

### Codex

```bash
codex mcp add molbio -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

Custom bridge URL:

```bash
codex mcp add molbio --env MOLBIO_BRIDGE_URL=http://127.0.0.1:7474 -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

To edit the configuration by hand, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.molbio]
command = "node"
args = ["/absolute/path/to/mcp-server/molbio-mcp.js"]

[mcp_servers.molbio.env]
MOLBIO_BRIDGE_URL = "http://127.0.0.1:7474"
```

Run `codex mcp list` to see the configured servers. In the `codex` terminal interface, `/mcp` shows the active ones. See the [Codex MCP documentation](https://developers.openai.com/codex/mcp).

### Antigravity

Add this block to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "molbio": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474"
      }
    }
  }
}
```

Run `agy mcp list` in the CLI, or `/mcp` in a session, to see the configured servers. See the [Antigravity MCP documentation](https://antigravity.google/docs/mcp/).

### Gemini CLI

```bash
gemini mcp add --scope user molbio node /absolute/path/to/mcp-server/molbio-mcp.js
```

Without `--scope user`, the command writes `.gemini/settings.json` in the current folder, and the server is available only there. With it, the command writes `~/.gemini/settings.json`.

To set a custom bridge URL, add this block to `~/.gemini/settings.json` instead:

```json
{
  "mcpServers": {
    "molbio": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474"
      }
    }
  }
}
```

Gemini CLI does not pass inherited environment variables with `TOKEN` or `KEY` in their names to MCP servers. Set `MOLBIO_BRIDGE_TOKEN_FILE` in `env` as well if you use it.

Run `gemini mcp list` to check the server. It shows a stdio server as connected only in a trusted folder; use `/permissions` in a session to trust the current folder. See the [Gemini CLI MCP documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md).

### Grok Build

```bash
grok mcp add molbio -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

Everything after `--` is the server command. The command writes `~/.grok/config.toml`.

Custom bridge URL:

```bash
grok mcp add molbio -e MOLBIO_BRIDGE_URL=http://127.0.0.1:7474 -- node /absolute/path/to/mcp-server/molbio-mcp.js
```

To edit the configuration by hand, add this to `~/.grok/config.toml`:

```toml
[mcp_servers.molbio]
command = "node"
args = ["/absolute/path/to/mcp-server/molbio-mcp.js"]
env = { MOLBIO_BRIDGE_URL = "http://127.0.0.1:7474" }
```

Run `grok mcp list` to see the configured servers, and `grok mcp doctor molbio` to check the configuration and the connection. See the [MCP server documentation](https://docs.grok.com/build/features/mcp-servers).

### Muse Code

Add this block to `~/.config/muse/settings.json` (or `$XDG_CONFIG_HOME/muse/settings.json`, keeping `"schema_version": 1` at the root):

```json
{
  "schema_version": 1,
  "mcp_servers": {
    "molbio": {
      "transport": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474"
      },
      "enabled": true
    }
  }
}
```

Run `/mcp` in a `muse` session to see the configured servers and active tools. See the [Muse Code documentation](https://dev.meta.ai/docs/muse-code/extending).

### Other clients

Register `node /absolute/path/to/mcp-server/molbio-mcp.js` as a local (stdio) MCP server in your client's configuration. Set the [environment variables](#environment-variables) the server reads in the same place. [Connect an MCP client to MolBio](https://github.com/jvogan/obsidian-molbio/blob/main/docs/non-claude-mcp-guide.md) describes a generic stdio configuration.

### First prompt

After registration, restart the MCP client and ask:

```text
Use the MolBio MCP tools. Call molbio_health first, then list plasmids and
summarize which notes have complete sequence data. Do not write to the vault.
```

For module customization:

```text
Use MolBio to list agent-visible modules. Probe each module before running it.
If an MSA module is available, run it on two short test sequences with
saveReport false and summarize stdout, stderr, warnings, and whether a report
was persisted.
```

---

## Available tools (133)

| Tool | Description |
|---|---|
| `molbio_team_inventory` | Read team status or submit, preview, apply and recover shared stock requests through the designated inventory authority. Uses a personal credential from MOLBIO_TEAM_TOKEN_FILE; actor and role in payloads never grant access. Notion actions include connected-host nonce attestation, publish previews, request intake and receipt acknowledgement. Edit, register, adopt and revert requests apply only with the token from a reviewed preview. |
| `molbio_health` | Check whether the Obsidian MolBio plugin HTTP bridge is reachable and healthy. Returns vault name and plugin version. |
| `molbio_agent_context` | Return live MolBio launch context for local agents: active vault/note/plasmid, Workbench selection, bridge gates, MCP path, registered operations, agent-visible modules, and model connection policy. |
| `molbio_list_plasmids` | List all plasmid notes in the vault. Returns an array of objects with name, path, length (bp), topology (circular/linear), featureCount, and hasSequence. Identity collisions are returned as identityConflict or featureIdentityConflict diagnostics. |
| `molbio_read_plasmid` | Read structured metadata and features for a single plasmid by name (case-insensitive). Returns name, length, topology, hasSequence, a full features array, and any construct/feature identity diagnostics. |
| `molbio_repair_duplicate_feature_ids` | Explicitly repair repeated feature ids in one plasmid note. Read molbio_read_plasmid or molbio_list_plasmids first, then pass its strong revision as expectedRevision. It returns the repaired feature ids and updated note summary. This repair needs the fresh expectedRevision; it has no separate preview receipt and fails closed on stale data. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_read_plasmid_raw` | Fetch the raw Markdown/YAML source of a plasmid note — useful when you need to inspect frontmatter, annotations, or the full sequence block verbatim. |
| `molbio_create_plasmid` | Create a new plasmid note in the vault. Returns the created target path and a plasmid summary. This direct create tool has no separate preview receipt; choose and review the note fields before calling. |
| `molbio_rename_plasmid` | Rename a plasmid and its Markdown note through Obsidian so wikilinks are updated safely. The plasmid block name and an exact matching H1 are updated too. Returns the renamed target path and summary. There is no separate preview receipt; require expectedRevision from molbio_read_plasmid to reject stale rename requests. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_delete_plasmid` | Move a plasmid note to Obsidian trash and return the deleted target. The deletion is recoverable according to the configured Obsidian trash policy. There is no separate preview receipt; require expectedRevision from molbio_read_plasmid to guard the target. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_add_feature` | Add a coordinate feature to an existing plasmid note and return its yamlIndex and updated summary. Pass the note strong expectedRevision from molbio_read_plasmid; stale coordinates fail with a 409-style revision conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_preview_feature_edit` | Preview a feature edit without writing. Returns before and after, the source revision, and a single-use receipt for molbio_edit_feature. Keep the request unchanged when applying. |
| `molbio_edit_feature` | Patch only the supplied fields of an existing feature; omitted fields keep their values. Use mode:"replace" with name, start, end, strand and type for an explicit replacement of editable fields in a plasmid note, identified by yamlIndex or featureId; returns the updated feature and summary. First call molbio_preview_feature_edit and pass its single-use previewReceipt, or pass the strong expectedRevision from molbio_read_plasmid; stale inputs refuse without writing. |
| `molbio_delete_feature` | Delete a feature and its coordinates from a plasmid note by yamlIndex or featureId; returns the updated summary. Pass the note strong expectedRevision from molbio_read_plasmid; stale coordinates fail with a 409-style revision conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_list_restriction_enzymes` | List built-in and custom restriction enzyme definitions plus the settings revision to pass when changing them. |
| `molbio_save_custom_restriction_enzyme` | Create a custom restriction enzyme definition in MolBio plugin settings and return the saved definition plus settings revision. There is no separate preview receipt; pass the current settings expectedRevision for every update from molbio_list_restriction_enzymes.revision. Bridge writes must be enabled. Required: pass expectedRevision from molbio_list_restriction_enzymes or molbio_list_enzyme_sets. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_delete_custom_restriction_enzyme` | Delete a custom restriction enzyme definition from MolBio plugin settings and return the removed name plus settings revision. There is no separate preview receipt; pass the current settings expectedRevision for every change from the matching list tool revision. Bridge writes must be enabled. Required: pass expectedRevision from molbio_list_restriction_enzymes or molbio_list_enzyme_sets. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_list_enzyme_sets` | List built-in and user-saved restriction enzyme sets, unresolved-set issues, and the settings revision to pass when changing them. |
| `molbio_save_enzyme_set` | Create or replace a user-saved restriction enzyme set in MolBio plugin settings and return the set plus settings revision. There is no separate preview receipt; pass the current settings expectedRevision for every replacement from molbio_list_enzyme_sets.revision. Bridge writes must be enabled. Required: pass expectedRevision from molbio_list_restriction_enzymes or molbio_list_enzyme_sets. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_delete_enzyme_set` | Delete a user-saved restriction enzyme set from MolBio plugin settings and return the removed name plus settings revision. There is no separate preview receipt; pass the current settings expectedRevision for every change from the matching list tool revision. Bridge writes must be enabled. Required: pass expectedRevision from molbio_list_restriction_enzymes or molbio_list_enzyme_sets. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_restriction_sites` | Find restriction enzyme recognition sites in a plasmid's sequence. Returns an array of site objects with enzyme name, recognition sequence, 1-based position, strand, and any methylation requirement. Recognition does not by itself imply cleavage. Pass an optional comma-separated list of enzyme names, savedEnzymeSet, or enzymeSet="common"/"all"; defaults to common enzymes. |
| `molbio_digest` | Simulate a restriction digest of a plasmid with one or more enzymes. Returns fragment objects (start, end, length, sequence, endEnzymes), the total cut count, plasmid length, and methylation warnings/excludedEnzymes. Default previews return a source-bound previewReceipt; save the same request with write:true and that receipt to create the UI digest report and gel PNG. Receipts expire after 10 minutes and work once. |
| `molbio_translate_feature` | Translate an annotated feature by stable featureId or yamlIndex using the same rules as the UI. CDS translation honors codon_start, transl_table, partial starts and table-specific initiator Met; non-CDS features use plain standard-code translation. Returns protein (terminal stop retained), rules and appliedRules (codonStart, translTable, initiatorRule, initiatorApplied, partial5, partial3), plus the source revision. Multipart joins use their stable featureId, spliced bases and one codon_start; inactive bindings refuse. CDSs with transl_except or exception="RNA editing" return INVALID_CDS instead of a raw-genomic protein; conflicting qualifiers also refuse. |
| `molbio_extract_feature_fasta` | Read DNA FASTA for a feature by stable featureId or yamlIndex. Multipart features require their stable ID and concatenate parts in genomic order, then reverse-complement the whole join for minus strand. Returns sequence, FASTA and source revision; inactive multipart bindings refuse. |
| `molbio_translate` | Translate a region of a plasmid's sequence into a protein. Specify start/end (1-based inclusive) and strand (1 = forward, -1 = reverse). Returns the protein string and length. |
| `molbio_gc_content` | Calculate the GC fraction (0.0–1.0) of a plasmid's sequence or a sub-range. Returns gc fraction, length, and the effective start/end used. Note: the generic gc-content operation (run via molbio_run_operation) returns a percentage (0-100) instead. |
| `molbio_find_orfs` | Find open reading frames in all 6 frames using the selected genetic code and initiator rules. Returns {minLengthAa, geneticCode, allowAlternativeStarts, orfs}: the values used and the ORF objects with start, end, strand, frame, lengthAa, and protein sequence. For circular plasmids, ORFs that span the origin are included. Inline output is bounded to 2,000 results and 400,000 protein aa; 422 RESULT_TOO_LARGE includes a verified suggestedMinLengthAa and minLength retry instruction. |
| `molbio_export_genbank` | Export a plasmid as a GenBank flat-file string (.gb format). Suitable for import into any GenBank-compatible tool. |
| `molbio_create_canvas` | Create an Obsidian Canvas (.canvas) file that visualizes a cloning strategy workflow. Supports three workflow types: "digest" (source → digest step → fragments), "subclone" (source → digest → insert → ligate → destination → result), and "overview" (plasmids placed side-by-side). Returns the canvas file path, node count, and edge count. There is no separate preview receipt; review the source selectors and workflow type before writing. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_import_fasta` | Import a FASTA-formatted sequence as a new plasmid note in the Obsidian vault. FASTA records carry sequence only (no features). An explicit topology argument wins; otherwise a [topology=circular\|linear] header tag is used, then topology defaults to linear. Returns the created note path and plasmid summary. There is no separate preview receipt; review the FASTA record and topology before calling. |
| `molbio_import_genbank` | Import a GenBank flat-file (.gb/.gbk) as a new plasmid note in the Obsidian vault. Features and ORIGIN sequence are parsed, sequence warnings are preserved in the note, and the created note receives MolBio metadata for Bases/Dataview views. Returns the created path and import summary. There is no separate preview receipt; review the source record before calling. |
| `molbio_snapshot` | Render and save a plasmid circular map as a PNG file in the Obsidian vault. Returns the vault-relative path of the saved PNG and its file size in bytes. There is no separate preview receipt; choose the target plasmid and output path before calling. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_align` | Align two DNA sequences using Needleman-Wunsch (global) or Smith-Waterman (local) algorithm. seqA and seqB can be raw DNA, unique plasmid names, or exact {path,id} selectors, up to 20,000 bp each. Uses the dialog’s exact alignment kernels and circular-origin score check; disconnecting cancels the analysis. Returns alignedA, alignedB, score, identity (0–1), gaps, and alignmentLength. Local searches flag ambiguousPlacement and report alternativePlacement when tied. |
| `molbio_compare_maps` | Compare restriction maps across multiple plasmids. Returns which enzymes cut all plasmids (common), which enzymes are unique to each plasmid, and the full list of enzymes found. Pass enzymeSet="all" to use all 212 built-in enzymes instead of the 30 common ones. Partial results include complete:false, unreadablePaths and parse messages in errors; do not treat their common cutters as a complete comparison. |
| `molbio_batch_digest` | Run a restriction digest with the same enzyme set on multiple plasmids. Returns fragment counts, cut counts, fragment sizes, and conservative methylation exclusions/warnings for each plasmid. Includes complete, unreadablePaths and errors; omitted unreadable sources carry their parse reason. |
| `molbio_find_plasmids_with_site` | Search all plasmid notes in the vault for those containing at least one recognition site for a given restriction enzyme. Returns the list of matching plasmid names plus complete, unreadablePaths and parse messages in errors for omitted sources. |
| `molbio_lookup_protein` | Search UniProt for protein entries matching a gene name and optional organism taxonomy ID. Returns up to 5 UniProtEntry objects with accession, gene names, organism, PDB cross-references, and description. Default organism: E. coli K-12 (taxId 83333). Omit taxId to search all organisms. |
| `molbio_open_in_chimerax` | Open a protein structure in ChimeraX using the ChimeraX REST server (localhost). ChimeraX must be running with Tools → Utilities → REST Server enabled, and the MolBio plugin uses its configured ChimeraX port. Provide an HTTPS CIF or PDB URL from AlphaFold or RCSB. This privileged action requires both Allow write access via HTTP bridge and Allow outbound network fetches via HTTP bridge to be enabled. |
| `molbio_fetch_alphafold` | Fetch AlphaFold structure prediction metadata for a UniProt accession. Returns the AlphaFoldPrediction object including CIF URL, pLDDT confidence, and model version. Use this to get the cifUrl needed by molbio_open_in_chimerax. |
| `molbio_fetch_pdb` | Download PDB-format text for an RCSB PDB entry. Returns the raw PDB file as text. Useful for parsing atom coordinates or feeding to structure viewers. |
| `molbio_gibson_assembly` | Perform an in-silico Gibson Assembly or Golden Gate assembly from multiple DNA fragments. Detects overlapping homology regions or overhangs and assembles them into a single circular construct. Every fragment is its top strand, 5'→3', in assembly order. In goldengate mode, a fragment's last overhangLength bases must equal the next fragment's first overhangLength bases; the product keeps that fusion site once. Do not reverse-complement the downstream site. Returns the assembled plasmid, junction details and exact parent targets. Use path + region for revision-checked source fragments; supplied sequences are unverified input. Set reverseComplement:true on a fragment to reverse its bases and features before checking overlaps. A Gibson product is numbered from its backbone, as in the dialog: the one circular source, or fragments[backboneIndex], read forward; otherwise fragment 1 starts it. The preview lists competingJoins when a mix can make more than one product. Default previews; write:true commits the exact reviewed product with previewReceipt. |
| `molbio_site_directed_mutagenesis` | Preview site-directed mutagenesis on an exact template path or id with expectedRevision from molbio_read_plasmid. Returns the dialog's overlapping mutagenic primers, Tm, warnings, changed coordinates and mutant with remapped features. Uses the dialog's fixed flank lengths and 78 °C warning threshold. Default previews; write:true commits the exact reviewed product with the unchanged single-use previewReceipt (10 minutes). |
| `molbio_simulate_pcr` | Simulate PCR amplification on a template plasmid using forward and reverse primers. Returns the expected PCR product(s) including sequence, length, and primer binding positions. The template must be a plasmid note in the vault with an attached sequence. Returns exact parent path/id/revision. Default previews; write:true saves productIndex with the previewReceipt. |
| `molbio_gateway_reaction` | Preview a Gateway BP or LR reaction from exact donor/entry and destination/expression note paths. Returns products and exact parent IDs/revisions. Commit with write:true and the unchanged previewReceipt; stale parents return a typed 409. |
| `molbio_list_codon_optimizers` | List available codon optimizer presets and codon-usage organism/table ids. Use this before optimize_codons when selecting organisms, built-in presets, or custom registered options. |
| `molbio_optimize_codons` | Optimize a DNA coding sequence for expression in a target organism using codon usage tables. Provide EITHER "sequence" (raw DNA) OR "plasmid"+"featureIndex" (vault CDS feature) — at least one source is required. Returns the optimized sequence, codon adaptation index (CAI), per-codon substitution details, and ranked candidates when an optimizer/candidate option is supplied. |
| `molbio_msa` | Perform a multiple sequence alignment (MSA) of two or more DNA or protein sequences using progressive alignment. Returns aligned sequences, consensus, conservation scores, DNA strand and origin adjustments, and row statistics against row 1 or the consensus with noReference. Row identity compares definite residue pairs and is null if none can be compared. identityWithGaps also counts definite residues opposite gaps. identityWithGapsComparedPositions gives its denominator, which is 0 when the numeric value is a fallback. Top-level identity is the fully conserved fraction, excluding ambiguous columns. |
| `molbio_rotate_origin` | Rotate a circular plasmid note so a new position becomes origin 1, shifting the sequence and every feature coordinate; returns the updated summary. Pass expectedRevision from the current note read; stale coordinates fail with a 409-style revision conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_sequence_edit` | Commit a replace, insert-before, insert-after, or delete in a plasmid sequence note; coordinates are 1-based inclusive and affected features are remapped. Returns the updated note summary and revision. First call molbio_preview_sequence_edit and pass its previewReceipt, or pass expectedRevision from a fresh molbio_read_plasmid; a receipt works once and expires 10 minutes after preview; a used, expired, or stale receipt/revision returns 409 and asks you to preview again. |
| `molbio_preview_sequence_edit` | Preview a sequence replace, insert-before, insert-after, or delete without changing the note. Returns the affected feature summary, strong source revision, and previewReceipt required by molbio_sequence_edit unless committing with expectedRevision. The receipt works for one commit within 10 minutes. |
| `molbio_preview_model_sequence_proposal` | Validate and preview local model sequence proposals without mutating the vault. Pass the JSON object emitted by a reviewed model adapter with kind="model-sequence-proposal"; MolBio normalizes each proposal into a sequence-edit request and reports affected feature changes. Apply an accepted proposal with molbio_apply_model_sequence_proposal and write access enabled. |
| `molbio_apply_model_sequence_proposal` | Apply one reviewed model sequence proposal to a plasmid. The proposal is validated, normalized to a sequence-edit request, and applied atomically through MolBio sequence-edit remapping. Returns the applied proposal summary, updated source revision, and decision report status and path when saved. First preview with molbio_preview_model_sequence_proposal and choose one result. All proposal intents require expectedRevision from molbio_read_plasmid in addition to their source-range precondition. This tool has no portable preview receipt. Bridge writes must be enabled. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_run_model_sequence_proposal` | Run an enabled, agent-visible local module that emits model sequence proposal JSON, then preview the proposals without mutating the vault. Use this for reviewed local adapters such as evo2-sequence-model, carbon-3b-sequence-model, esm-c-protein-model, or esm3-protein-model. The bridge requires local module execution enabled and a module contract with outputArtifactTypes including "model-sequence-proposal". |
| `molbio_ligate` | Perform an in-silico restriction ligation of two digest fragments to create a new circular construct. Digests both plasmids with the specified enzymes, selects fragments by index (0-based, sorted by length descending — matching digest output), checks overhang compatibility at both junctions, assembles the combined sequence and remaps features. Returns the planned plasmid, junction info and exact parent targets. Both plasmids must have sequences attached. insertOrientation selects auto (default), forward, or reverse; auto tries reverse only if forward fails. The result reports the placed orientation. Each backbone/insert object requires the source note expectedRevision from molbio_read_plasmid. Default previews; write:true commits the exact reviewed product with previewReceipt. |
| `molbio_run_external_msa` | Align DNA or protein sequences with the external aligner configured in MolBio. Returns aligned sequences, consensus, strand and origin adjustments for DNA, and row statistics against the reference or consensus. This privileged action requires bridge write access. |
| `molbio_parse_sanger_trace` | Parse a Sanger sequencing trace from base64-encoded .ab1 binary data. Returns sample name, base calls (with quality scores and peak positions), fluorescence channel data, trace length and the untrusted flag for damaged traces. |
| `molbio_list_sanger_traces` | List all Sanger trace files (.ab1 / .abi) in the vault. Returns an array of objects with name, path, and extension. |
| `molbio_align_sanger_trace` | Align the base calls from a Sanger trace against a reference plasmid sequence using Smith-Waterman local alignment. Both the trace file and the reference plasmid must exist in the vault. Searches the whole reference, up to 20,000 bp each for the selected read and reference; larger inputs are rejected without truncation. Returns alignedA, alignedB, score, identity, gaps, alignmentLength, placement (status, reason and competing locus when available), verification and verificationReport. startA/endA and placement.alternative.readStart/readEnd are 1-based inclusive raw trace coordinates on either strand. A circular reviewedSpan can cross the origin. |
| `molbio_list_operations` | List all registered bio operations. These are pluggable operations that can be added without modifying the core codebase. Returns operation name, description, HTTP method, path, and input schema. |
| `molbio_run_operation` | Run a registered bio operation by name. Use molbio_list_operations first to discover available operations and their input schemas. The selected operation defines what it changes and returns; follow its previewReceipt, dryRun, write:false, and expectedRevision fields when present. This wrapper adds no separate preview receipt. |
| `molbio_notebook_relationship_canvas` | Build an Obsidian JSON Canvas relationship map for Notebook Home rows. Returns canvas JSON, graph summary, and warnings without writing files. |
| `molbio_lineage_canvas` | Build an Obsidian JSON Canvas plasmid lineage map from note paths, parent metadata, and markdown-derived links. |
| `molbio_bases_create_or_update` | Create or plan starter Obsidian .base files for MolBio constructs, review queues, imports/exports, evidence/materials, and lineage repair. Returns each planned or written path and action. Calls preview by default; pass write:true to write (no receipt needed). For overwrite=true, pass expectedRevisions for existing files. |
| `molbio_artifact_register` | Create or plan a MolBio artifact research-object note with path, kind, MIME type, checksum, and source provenance. A missing source returns 422 INVALID_INPUT with its path. Returns the artifact note, target path, action, and checksum. Calls preview by default; pass write:true to write (no receipt is required for a first write). For overwrite=true, pass expectedOutputRevision. |
| `molbio_operation_report_create` | Create or plan a durable MolBio operation report note with structured artifact provenance and review metadata. Invalid report fields return 422 INVALID_INPUT with a readable reason. Returns the report note, target path, and action. Calls preview by default; pass write:true to write (no receipt is required for a first write). For overwrite=true, pass expectedOutputRevision. |
| `molbio_export_package_materialize` | Preview or write an RO-Crate package. Existing target files are listed in preview warnings before replacement. Public privacy refusals return 422 EXPORT_PRIVACY_REFUSED with error, reason, sourcePath and optional target. A write creates metadata, manifest, and source-copy files in the vault, then returns the plan, verified materialized paths, and pendingCopyEntries: []. Commit with the previewReceipt returned by write:false; it binds the root, source revisions, included private paths, package options, and warnings. includePrivate:true requires its own matching privacy-scoped receipt. A receipt works once and expires 10 minutes after preview. |
| `molbio_ppi_network` | STRING-DB protein-protein interaction network helper. Pure: no network calls inside the bridge. mode='url' builds the canonical /api/json/network URL for a query; mode='parse' (default when json is supplied) converts a pre-fetched STRING JSON payload into a typed PpiNetwork (nodes, edges, score breakdowns, warnings). |
| `molbio_go_dag_slice` | Gene Ontology DAG slice helper. Pure: no network calls inside the bridge. Modes: 'terms-url' / 'ancestors-url' build QuickGO REST URLs for a list of GO IDs; 'parse-terms' parses a /terms response into typed GoTerm[]; 'parse-ancestors' parses a /terms/{ids}/ancestors response into a map of id → ancestor list. |
| `molbio_taxonomy_tree` | NCBI taxonomy tree helper. Pure: no network calls inside the bridge. Modes: 'esearch-url' / 'efetch-url' build E-utility URLs; 'parse-esearch' returns tax ids from an esearch XML payload; 'parse-efetch' returns TaxonRecord[] from an efetch XML payload; 'build-tree' assembles records into a TaxonomyTree, optionally compacted. |
| `molbio_construct_deps_graph` | Build a typed construct dependency DAG rooted at a target note. Pure (no network, no vault writes). Walks backwards through parent plasmids, cloning operation reports, primers, parts, and external sources with cycle detection and a configurable depth cap. |
| `molbio_similarity_graph` | Build a k-mer Jaccard similarity graph for a list of DNA or protein sequences. Pure (no network). Returns nodes (one per input), edges where Jaccard >= threshold, and validation warnings. Defaults: k=6 for DNA, k=4 for protein; threshold is unitless 0..1. |
| `molbio_codon_cluster_build` | Cluster a set of coding sequences by codon-bias cosine distance using UPGMA. Pure (no network). Returns a dendrogram (root + nested children), pairwise distance matrix, per-sequence codon frequency vectors, and warnings. Stop codons and ambiguous codons are excluded; pseudocount stabilises near-zero vectors. |
| `molbio_restriction_heatmap_build` | Build a restriction-enzyme x plasmid cut-count heatmap for a set of plasmids. Pure (no network). Returns the count matrix, resolved enzyme/plasmid lists, summary statistics (max counts, unique cutters), and warnings. Unknown enzyme names are skipped with a warning; plasmids without sequences are dropped. |
| `molbio_provenance_timeline_build` | Build a temporal provenance DAG from a list of ProvenanceEvent records, optionally filtered to a target note path. Pure (no network, no vault writes). Returns lane-assigned nodes, kind histogram, and warnings (orphan parentChecksums, malformed timestamps, etc.). |
| `molbio_feature_inventory_build` | Build a flat queryable feature inventory across plasmid notes. Pure (no network, no vault writes). Returns one entry per feature (plasmidPath, plasmidName, featureIndex, name, type, start, end, strand, length, color, label) plus aggregate counts (countsByPlasmid, countsByType, countsByName) and warnings (plasmids with no annotated features, malformed entries, etc.). |
| `molbio_notebook_connections_build` | Build a unified connections graph for a target construct, combining lineage, construct deps, notebook relationships, similarity, and provenance into one view with per-lens slices. Pure (no network, no vault writes). Each input sub-graph is optional; populated lenses contribute deduplicated nodes (path-keyed) and faithfully-preserved edges, with BFS depth computed from the target. |
| `molbio_connections_center_build` | Vault-backed companion to molbio_notebook_connections_build. Takes only a targetPath; runs all four collectors against the live vault (notebook graph, lineage, construct deps, provenance) and feeds the result through the same builder. Returns a deduplicated NotebookConnectionsView with per-lens slices and BFS depth from the target. Use this when you only have a target path; use molbio_notebook_connections_build when you want pure-function semantics with caller-supplied sub-graphs. |
| `molbio_graph_neighbors` | Return the local neighborhood around a vault note as JSON nodes + edges + a citations array. Each citation carries the source file and frontmatter key that produced the edge, so an LLM can ground answers in concrete vault references. Built on connections_center_build with depth filtering. |
| `molbio_shortest_path` | Unweighted BFS over the unified MolBio connections graph. Returns the shortest path between two vault notes plus the chained edges (with their evidence). Useful for "how is X linked to Y?" queries. |
| `molbio_context_pack` | Build a consolidated context pack for a vault note: depth-N neighbors, frontmatter projection, every evidence citation, and inventory linkages. Designed for agents that want to ground LLM answers in concrete vault data without re-querying the bridge. Private focal notes are refused; private neighbors are omitted and counted. |
| `molbio_find_conflicts` | Vault-wide conflict scan. Detects: (a) parent references in molbio-parent-notes that do not resolve to a vault file, (b) inventory-stocks ids on plasmid notes that reference missing inventory, (c) primer notes whose sequence does not bind on the linked plasmid (forward or reverse complement), (d) features whose start/end falls outside the plasmid's declared length (surfaces stale features after sequence edits). JSON-only output for agent triage. |
| `molbio_inventory_index_build` | Build a queryable inventory index from molbio-kind: inventory note candidates. Pure (no network, no vault writes). Returns parsed InventoryItem[] (id, name, kind, status, location, concentration/amount/expiry, derivativeOf, plasmidPath, tags) plus countsByKind, countsByStatus, needsRestock (low/depleted), expired (past today), and warnings. |
| `molbio_inventory_item_register` | Build the markdown body for a new inventory item note (does NOT write to the vault — caller writes via Obsidian APIs). Checks current vault barcode and well claims. Returns the parsed InventoryItem, suggested vault path, validation result (errors / warnings), and markdown. Save through inventory_bulk_import to check claims again at commit. |
| `molbio_inventory_item_update` | Build a preservation-aware update for an existing inventory source note. Requires complete source markdown and a strong expectedRevision, then edits only managed fields while preserving unknown frontmatter/comments/body. Checks current vault barcode and well claims; save through inventory_bulk_import to check again at commit. Use inventory_item_register for a new draft. createdAt is always preserved. |
| `molbio_inventory_item_lookup` | Filter a list of InventoryItem records by id, name (case-insensitive substring), kind, status, location substring, or tag. Pure (no network, no vault writes). Returns the matched subset and matchCount. |
| `molbio_inventory_plasmid_links_build` | Group inventory items by plasmidPath to surface which plasmid notes have which physical stocks. Pure (no network, no vault writes). Returns PlasmidStockLink[] (one per linked plasmid path) plus linkCount and stockCount aggregates. Items without plasmidPath are skipped. |
| `molbio_inventory_drift_report_build` | Build a three-way drift report between inventory items and plasmid notes. Pure (no network, no vault writes). Returns brokenPlasmidLinks (items pointing at unknown plasmid paths), orphanedPlasmidStocks (kind=plasmid-stock items missing plasmidPath), unmatchedFrontmatterStocks (plasmid notes whose inventory-stocks frontmatter references unknown item ids), and missingReverseLinks (valid forward links absent from the target backlink list), plus per-bucket counts. |
| `molbio_inventory_bulk_import` | Preview or import CSV/TSV inventory rows (including custom property columns and reusable saved mapping presets). A commit creates or updates one InventoryItem note per accepted row and returns BulkImportReport (total, created[], skipped[], errors[], dryRun, commitStatus, and recoveryManifest when rollback runs; inspect commitStatus and recoveryManifest before retrying an atomic import). Commit only with previewReceipt from dryRun:true; the receipt binds exact input, options, customColumns, savedMappingId, generated time, and inventory source revisions. It works once and expires 10 minutes after preview. |
| `molbio_inventory_bulk_import_dry_run` | Preview a CSV/TSV inventory import (including custom property columns and saved mapping presets) without writing. Returns the same BulkImportReport as inventory_bulk_import (total/created/skipped/errors/dryRun) but never touches the vault. |
| `molbio_inventory_query` | Query live vault inventory items with optional Saved View resolution, search, kind/status/location/restock filters, typed multi-pill filters, custom-column sorting, pagination, and JSON or CSV output. Private and unreadable stock notes are excluded before filtering or counting. |
| `molbio_inventory_properties_discover` | Profile built-in and custom frontmatter properties across live vault inventory items, returning completeness coverage, detected types, sample values, and top values for low-cardinality fields. Private and unreadable stock notes are excluded before counting or profiling. |
| `molbio_inventory_views_list` | List local saved inventory views and saved bulk-import mapping presets from MolBio plugin settings, returning views, importMappings, and the current settingsRevision required by inventory_view_save and inventory_view_delete. |
| `molbio_inventory_view_save` | Create, update, or rename a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') in MolBio plugin settings. Returns the saved entry, updated collection, created flag, and new settingsRevision. There is no separate preview receipt; pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409). |
| `molbio_inventory_view_delete` | Delete a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') by id or name, or clear all visible entries with resetAll:true. Returns deletedId, deletedName, remainingCount, and new settingsRevision. There is no separate preview receipt; pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409). |
| `molbio_schema_registry_list` | List the versioned MolBio metadata schema registry used for Obsidian Properties/Bases, graph extraction, ELN records, and agent repair suggestions. |
| `molbio_schema_projection_build` | Build canonical MolBio schema/Bases projection fields for a note frontmatter object. Pure and read-only. |
| `molbio_schema_repair_report` | Inspect note frontmatter against the MolBio schema registry and return missing fields, alias canonicalization suggestions, stale schema versions, and deterministic patches. |
| `molbio_audit_event_build` | Build an append-only MolBio audit ledger JSONL event with actor/client/tool envelope, input/output IDs, hashes, and provenance-timeline projection. |
| `molbio_audit_ledger_append_plan` | Append-plan a MolBio audit event onto JSONL ledger text, adding ledgerSequence and previousEventHash for tamper-evident local audit chains. |
| `molbio_inventory_transaction_build` | Draft an inventory transaction and return the updated item plus transaction-note markdown after checking current vault barcode and well claims. Read the source stock first and supply expectedRevision. Save through inventory_bulk_import with the returned expectedRevisions, clearFieldsByRow and transactionsByRow to refuse stale drafts, preserve explicit clears and record the exact lot history at commit. |
| `molbio_protocol_run_record_build` | Build version-pinned protocol and optional protocol-run notebook records with protocol hash, materials, inputs, outputs, parameters, observations, and result sections. |
| `molbio_notebook_cell_build` | Build a typed MolBio notebook cell: markdown, plasmid, sequence, operation, table, warning, or code, or an ELN record cell: sample, material, inventory-transaction, protocol-step, citation, artifact, verification, dataset, or result. |
| `molbio_notebook_export_profile_plan` | Build explicit RO-Crate/.eln/ISA/BioCompute export profile artifacts from an existing notebook export plan. |
| `molbio_eln_connector_dry_run` | Build a dry-run plan for handing MolBio objects/export profiles to eLabFTW, openBIS, protocols.io, Notion, or RSpace. No network calls. |
| `molbio_graph_repair_plan` | Build a reviewable graph/schema repair plan from schema repair issues, missing graph links, and non-canonical relation keys. |
| `molbio_excalidraw_emit_plasmid` | Emit an Excalidraw scene for a plasmid construct as either an Obsidian-Excalidraw .excalidraw.md note (default; participates in graph view + search) or a vanilla .excalidraw JSON file. Caller supplies the parsed plasmid (name/length/topology/features); the engine renders the backbone + each feature with biology-aware colouring. Returns the written path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file. |
| `molbio_excalidraw_emit_graph` | Emit a node-link graph as an Excalidraw scene. Pure layout (circular layout when nodes lack x/y; honours explicit coordinates when present). Edges become bound arrows with optional labels. Use this for agent-built ad-hoc scenes where the four shape-specific emitters do not fit. Returns the written path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file. |
| `molbio_excalidraw_emit_connections` | Emit a Connections-Center-shaped scene as Excalidraw. Caller supplies a center note name plus a set of nodes tagged with their originating lens (lineage/construction/notebook/similarity/provenance) and lens-tagged edges. Engine paints lens sectors around the center node using the same palette as the in-app Connections Center modal so exported scenes are visually consistent. Returns the written path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file. |
| `molbio_excalidraw_emit_inventory` | Emit an Excalidraw scene showing inventory items on the left, plasmids on the right, and arrows between each item and its linked plasmid(s). Mirrors the shape used by inventory_plasmid_links_build so a paired call can render the linkage as a sketchable diagram. Returns the written path, action, and scene size. There is no separate preview receipt; pass expectedOutputRevision when overwriting an existing file. |
| `molbio_sankey_operations_build` | Build an operation-flow Sankey diagram from a list of operation events. Each event contributes input → operation → output edges; the engine layers the resulting DAG by BFS column assignment and aggregates link weights by frequency. Optional filters cover ISO date range, operation-kind allowlist, minimum link weight, and a root artifact id (restricts to that artifact's lineage — both ancestors and descendants). Pure (no network, no vault writes). |
| `molbio_canvas_strategy_emit` | Emit an Obsidian JSON Canvas (.canvas) representing a cloning workflow. Resolves the target plasmid note (parses its ```plasmid block) and any primer notes you list, then lays out backbone + insert + primers + digest/PCR + assembly + QC + final plasmid cards on a left-to-right grid. Returns the written canvas path, node count, warnings, and action. There is no separate preview receipt; pass expectedRevision for the source plasmid when you need to guard the reviewed input. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_golden_gate_catalog` | List the in-app Golden Gate Type IIS enzyme catalog, Golden Braid template, and default overhang pool. Read-only. |
| `molbio_golden_gate_validate` | Validate Golden Gate part overhangs using the same in-app rules: shape, uniqueness, junction compatibility, palindromes, and internal Type IIS sites. Read-only. |
| `molbio_golden_gate_assemble` | Assemble a Golden Gate construct preview from ordered parts or preview-ready fragments. Returns plasmid and junction diagnostics without writing files. |
| `molbio_golden_gate_plan_overview` | Build a read-only Golden Gate assembly plan overview with part, junction, primer, domestication, and graph summaries. No vault writes. Note: each primer pair's quality.gc is a fraction (0-1), not a percentage. |
| `molbio_golden_gate_create_construct` | Preview or create one plasmid workbench note from a Golden Gate assembly. Returns exact parent paths, IDs and revisions with the target path, plasmid summary, junctions, order, enzyme, validation, warnings, and previewReceipt. First call with write:false, then commit with that receipt; set acknowledgedWarnings:true after reviewing any warnings. A receipt works once and expires 10 minutes after preview. |
| `molbio_golden_gate_design` | Assign or preserve Golden Gate overhangs for ordered parts and optionally return preview-ready assembly fragments. Read-only. |
| `molbio_golden_gate_domesticate` | Scan sequences for internal Type IIS sites that must be domesticated before Golden Gate assembly. Read-only. |
| `molbio_golden_gate_splitset` | Build an ordered Golden Gate split set by assigning compatible overhangs, including optional Golden Braid labels. Read-only. |
| `molbio_graph_rag_lite` | Retrieve structured graph facts in one of five modes — local \| lineage \| workflow \| global \| conflicts. Returns mode-specific `facts` + `citations` an agent can ground answers on. No LLM bundled; pure retrieval. Repeat calls reuse cached graph and conflict indexes. |
| `molbio_submit_module_draft` | Changes MolBio plugin settings by staging a local module config as a disabled draft. Returns a draft id, validation state, and next step; approval happens only in MolBio after the user clicks Review. If a connection failure leaves the commit state unknown, retry the same request with the returned idempotencyKey. |
| `molbio_get_module_draft` | Changes nothing. Reads a submitted MolBio module draft and returns its current review state, exact config, validation errors, probe result, and fixture result; approval happens only in MolBio Module Manager. |
| `molbio_list_modules` | List approved, enabled local MolBio adapters available to agents. This changes nothing and returns their execution contracts; module approval happens in MolBio Module Manager. |
| `molbio_probe_module` | Probe an already approved, enabled local MolBio adapter. Runs its configured probe command and returns current health, security status, contract, errors, and warnings; approval happens in MolBio. |
| `molbio_run_module` | Run an approved, agent-visible local adapter and return its status and bounded output. Provide source with a note path, strong revision, and inclusive range to read current bases in MolBio, or supply raw text, sequences, or JSON. outputPreview identifies complete, truncated, or aliased text fields, with up to 32 KiB of main output. Use report.path when saved to read the complete module output. Reports are requested by default when bridge writes are enabled and support up to 1 MiB of module output. Set saveReport=false for a preview. Approval happens in MolBio. |
| `molbio_design_primers` | Preview ranked primer pairs using the primer dialog engine and defaults. Select a plasmid by path or ID and a featureId or 1-based range. Returns Tm, GC, product sizes, warnings, saveRequests and the full-note revision. Save one saveRequest with molbio_add_primer and expectedRevision from this preview. |
| `molbio_import_trace` | An agent overwrite replaces only a file the same route wrote and nobody changed since; anything else gets OVERWRITE_REFUSED. Import an AB1/ABI trace from a vault path or ab1Base64 with fileName. Preview first (write:false, default), review the companion note and destinations, then repeat with write:true and the unchanged single-use previewReceipt. Keeps raw trace bytes and records Activity. collision defaults to cancel; rename keeps both; overwrite updates importer-owned note fields and requires safe binary overwrite support. referencePath is optional; null clears a prior reference. |
| `molbio_list_primers` | List user primers. If no user library exists, the response says how many read-only sample primers are available. Pass library:samples to read them explicitly, or includeRevision:true for a user-library revision envelope. |
| `molbio_add_primer` | Save a designed pair to its plasmid map using {path/id, pair} and expectedRevision from molbio_design_primers, or add a primer to the vault's Primers.md library, computing Tm and GC automatically. Returns the saved primer and library revision. There is no separate preview receipt; use molbio_list_primers with includeRevision:true and pass expectedRevision for an existing library update; omit it only to create a missing library. |
| `molbio_delete_primer` | Delete a primer from the vault's Primers.md library by name and return the removed primer plus library revision. There is no separate preview receipt; use molbio_list_primers with includeRevision:true and pass its required expectedRevision to guard deletion. Required: pass expectedRevision from molbio_list_primers with includeRevision:true. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_nudge_feature` | Shift one feature coordinate on a plasmid note and return the updated feature summary. Pass the current note expectedRevision; stale coordinates fail with a 409-style revision conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_reverse_feature_strand` | Flip a feature's strand in the plasmid note and return its updated summary. Pass the current note expectedRevision; stale source revisions fail with a 409-style conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |
| `molbio_duplicate_feature` | Add a copy of a feature, including its coordinates, to the same plasmid note and return the new feature summary. Default name suffix is ' copy' — override via nameSuffix. Pass the current note expectedRevision; stale coordinates fail with a 409-style revision conflict. Required: pass expectedRevision from molbio_read_plasmid for the source note. Missing revisions return REVISION_REQUIRED (HTTP 428); stale revisions return 409. |

Golden Gate fusion sites in `molbio_gibson_assembly` (and HTTP `POST /gibson-assembly`) with `mode: "goldengate"`: send every fragment as its top strand, 5′→3′, in assembly order. Fragment *n* must end with the same `overhangLength` bases that fragment *n*+1 starts with, written identically, and the product keeps that fusion site once. For fusion sites AAGG and TTCC, fragment B is `AAGG…TTCC` and fragment C starts with `TTCC`. A fragment *n*+1 that starts with the reverse complement of the site (`CCTT…` after `…AAGG`) fails with `No overlap found at junction …`, unless the site is its own reverse complement, as `ACGT` is. Send the shared site unchanged.

Golden Gate note: use `molbio_golden_gate_plan_overview` for compact planner summaries; it omits full mutated sequences and reports proposal lengths. Refused assemble/overview previews return `ok:false` and recovery diagnostics without a product sequence, construct summary, or construct graph. Overview previews always check parts and fusion junctions for Type IIS sites, even if `detectDomestication:false` is passed. Use `molbio_golden_gate_domesticate` when an agent needs edit-ready `mutatedSequence` proposal payloads. A part with `role: "backbone"` must declare full `embedded` incoming-overhang ownership plus sequence-bound `preparedDigest` proof (enzyme, both observed sticky ends, and the exact core hash); omitted or stale proof fails closed.

Gibson fragments accept `reverseComplement:true` on both source (`path` + optional `region`) and supplied (`sequence`, optional `features`) inputs. It reverses the selected fragment after `region.strand`, flipping feature strands and mapping coordinates before checking overlaps. The dialog's **Reverse complement** checkbox applies the same transformation before designing overlap primers. The saved operation parameters record the choice. Gibson previews return advisory `expressionWarnings` naming antisense CDS/promoter pairs and junction fusion frame/early-stop concerns; `ok` and junction badges describe overlap compatibility only. Review these warnings before Create; antisense warnings in the dialog offer **Reverse complement fragment N**, which also redesigns recovered overlap primers. Gibson previews also return `competingJoins` (the same lines the dialog shows under "More than one product can form") when a mix can make a second product. A Gibson product is numbered from its backbone as in the dialog: the one circular source, or `fragments[backboneIndex]` (0-based, the dialog's Backbone role), read forward, so its base 1 is product base 1; the preview then returns `origin`. With no single backbone, fragment 1 starts the product.

Cloning saves use source-bound previews. `molbio_site_directed_mutagenesis`, `molbio_simulate_pcr`, `molbio_gibson_assembly`, `molbio_gateway_reaction`, and `molbio_ligate` default to preview; keep the exact request and add `write:true` plus its unchanged `previewReceipt` to save. Previews return `parentTargets` with each exact note path, construct ID when present, and full-note revision, and an exact output target. Receipts work once and expire after 10 minutes. Parent edits, renames and deletions return `409 SOURCE_CHANGED` with `sourcePath`; a newly occupied output returns `409 OUTPUT_CHANGED`. Both require a new preview. Reuse an `idempotencyKey` only to retry the same commit.

SDM (`molbio_site_directed_mutagenesis`, HTTP `POST /site-directed-mutagenesis`) requires an exact template `path` or `id`, its `expectedRevision` from `molbio_read_plasmid`, and one `mutation`. Its revision stays in the JSON body, for both HTTP and MCP. Supported edits are `{kind:"point",position:898,newBase:"G"}`, `{kind:"replace",position:897,newCodon:"CGT"}` (pUC19 AmpR H5R), `{kind:"insert",position:1001,insertion:"GGATCC"}` (after that base), and `{kind:"delete",start:1002,end:1010}` (inclusive). Coordinates are 1-based; bases A/C/G/T only; insertions/deletions max 20 bp. Returns `primers` (sequences, Tm, GC, lengths, binding spans, warnings), normalized `mutation`, `changedCoordinates`, `warnings` and the full mutant `plasmid` with remapped features. `changedCoordinates.template` is null for insertion (with `afterPosition`); `.product` is null for deletion. The dialog has fixed arm lengths and a 78 °C warning threshold; this tool uses those same settings. Unknown arm/Tm options are refused. Missing/malformed/stale source revisions return `REVISION_REQUIRED` (428), `INVALID_REVISION` (400), or `REVISION_CONFLICT` (409). Unresolved templates and multipart sources are refused. The reviewed product is saved with operation parameters, parent provenance, Activity and the agent ledger entry.

Ligation (`molbio_ligate`, HTTP `POST /ligate`) accepts `insertOrientation: "auto" | "forward" | "reverse"` (default `"auto"`). Auto tries forward, then reverse if needed; explicit choices never fall back. Unknown values return 400. The preview receipt binds this choice, and saving with another orientation is refused. The response reports the placed `insertOrientation`; saved operation parameters record the requested choice and `resolvedInsertOrientation`.

PCR accepts exact `path`/`id` or `template` (`templatePath`/`templateId` aliases), primers, and `productIndex` (default 0). Gibson accepts source fragments `{path, region:{start,end,strand}}` (inclusive 1-based coordinates, strand `1` or `-1`, optional region for the full note). Supplied `{sequence,features?}` fragments are also accepted and are labelled unverified; only actual note sources have vault ancestry. Gateway accepts `{reaction:"BP"|"LR", donorPath, destinationPath}`: BP uses attB donor + attP destination; LR uses attL entry + attR expression vector. Only its main product is saved.

Golden Gate creation previews with `write:false`, then saves with the unchanged `previewReceipt` and, after you review any warnings, `acknowledgedWarnings:true`. Source parts use `sourcePath` and optional `sourceRange`; omit sequence to extract it from the note. An explicit core must match that region. Omit `sourcePath` for detached unverified input. `409 OP_SOURCE_CHANGED` names a changed or missing reviewed parent. Saves persist exact paths, IDs and reviewed revisions in the same cloning provenance fields used by native UI saves.

HTTP preconditions: sequence and feature edits require a receipt or strong `If-Match`; other direct existing-note/settings writes require `If-Match` and return `428 REVISION_REQUIRED` when it is missing. Canvas creation and PNG snapshots require the source note revision because they append source Activity; `canvas_strategy_emit` also requires that source revision. MCP callers use `expectedRevision` from a fresh note read. Missing preconditions are rejected, rather than applying to the latest bytes. See [the HTTP contract](https://github.com/jvogan/obsidian-molbio/blob/main/docs/extension-api.md#source-bound-http-cloning).

### Review and undo a feature edit

Read the exact note path with `molbio_read_plasmid`, then preview only the fields to change:

```js
const request = { path: "pUC19.md", featureId: "mbf_sample_puc19_mcs", name: "Cloning site" };
const preview = await molbio_preview_feature_edit(request);
// Review preview.before and preview.after, including coordinates and strand.
await molbio_edit_feature({ ...request, previewReceipt: preview.previewReceipt });
```

Omitted fields keep their values. `mode: "replace"` requires `name`, `start`,
`end`, `strand` and `type`; omitted optional editable fields are removed.
The stable identity and unmanaged imported metadata are kept.
Receipts bind the exact request, feature selector, target path and full-note
revision. They expire after ten minutes and can be applied once. Changed inputs,
stale notes and replays return `409 PREVIEW_RECEIPT_STALE` without changing the note.
Alternatively, apply with the fresh note's `expectedRevision`.

Feature edit, delete, nudge, reverse-strand and duplicate accept `featureId`
without `yamlIndex`. Duplicate IDs require an explicit matching index or repair.
HTTP callers use `/plasmids/:name/features/by-id?featureId=...&path=...`;
preview is `POST` to that path with `/preview` before the query, apply is `PUT`.
A numeric `yamlIndex` also works. Keep revision protection when retrying errors.

In the open workbench or plasmid panel, **MolBio: Sequence: Undo edit** restores
the exact note bytes before an agent's feature or sequence edit; Redo reapplies
them. A notice names the agent edit. Each undo/redo is a new settled ledger write,
linked to the original agent record. Any intervening note change refuses Undo.
The undo history is in memory for this app session, like ordinary feature edits.

### Tool behavior notes

- Restriction scans report recognition matches. For unsupported cleavage (AloI, BplI, FalI, PsrI and AvaIII), site records include `siteKind: "recognition-only"`, inclusive `recognitionStart`/`recognitionEnd`, and `digestUnavailableReason`. The enzyme catalog returns `overhang: null` with that reason, rather than a placeholder cut chemistry. Digest and cut displays exclude these matches.

- Most tools operate entirely on local vault data through the loopback bridge.
- Native workflow tools for canvases, Bases, artifact registration, operation
  reports, and package materialization use the same operation registry as the
  HTTP bridge. Calls that write files still require bridge writes to be enabled.
- `molbio_bases_create_or_update`, `molbio_artifact_register`, `molbio_operation_report_create`,
  `molbio_export_package_materialize`, `molbio_excalidraw_emit_plasmid`,
  `molbio_excalidraw_emit_graph`, `molbio_excalidraw_emit_connections` and
  `molbio_excalidraw_emit_inventory` preview unless `write` is `true`. A preview writes nothing; an
  Excalidraw preview returns `action: "preview"` with the planned path.
- Output paths and folders (`outputPath`, `notePath`, `path`, `folder`,
  `packageFolder`) must stay in the notes area. A path that starts at a drive
  or the filesystem root, contains `..`, or has a segment starting with `.`
  (such as `.obsidian` or `.git`) returns `422 UNSAFE_OUTPUT_PATH` with the
  reason, before any preview or write.
- A note whose plasmid block does not parse returns `422 PARSE_ERROR` with the
  parse message and its `path`, instead of 404. `molbio_list_plasmids` lists
  such notes after the readable ones as `{name, path, unreadable: true, code,
  error}`.
- Refusals carry their reason: bad sequence symbols return
  `422 INVALID_SEQUENCE`, a failed Golden Gate assembly (such as an internal
  BsaI site) `422 ASSEMBLY_FAILED`, a used barcode or occupied well
  `409 STOCK_CONFLICT` with `field`, and rotating a linear or multipart note
  `422 ROTATE_REFUSED`.
- Primer design through `molbio_design_primers` refuses duplicate feature IDs
  with `409 DUPLICATE_FEATURE_ID`, `groups: [{id, indices}]`, and a repair
  instruction. Repair the IDs and preview again, including when designing by range.
- `molbio_golden_gate_create_construct` requires an `outputPath` ending in `.md`;
  a different extension returns `422 UNSAFE_OUTPUT_PATH` before writing.
- Inventory registration and update through `molbio_inventory_item_register`
  and `molbio_inventory_item_update` require text location fields. Malformed
  fields return `422 INVALID_INPUT` naming the field. Updates accept `null`
  to clear a location field or the whole location. Unreadable stock ownership
  returns `409 STOCK_OWNERSHIP_UNVERIFIED` with `unreadablePaths`; open and repair
  those notes, then retry. A readable conflicting claim returns `409 STOCK_CONFLICT`.
- The raw `reverse-complement`, `translate-sequence`, `gc-content`, and
  `restriction-scan` operations accept the full DNA IUPAC alphabet, matching
  note routes and the UI engines. Ambiguity calls are preserved; invalid DNA
  returns `422 INVALID_SEQUENCE`. Raw GC is a percentage; note GC is a fraction.
- `molbio_batch_digest` accepts `hostMethylation: {dam, dcm}` for every source,
  with both fields boolean, and returns the selected flags. It uses the same
  substrate rules as `molbio_digest` and the UI. Omit the flags for the default
  unknown-host behavior; false/false selects unmethylated DNA. Malformed flags
  or a conflicting `methylationContext` return `400 INVALID_FIELD`.
- `molbio_ligate` includes each source digest's warnings in `warnings`, prefixed
  with `backbone:` or `insert:`, followed by the ligation warnings. Preview succeeds
  with HTTP 200 when the fragments can ligate; warnings still require review.
- A `featureId` that more than one feature carries edits, deletes or
  translates the row at `yamlIndex` when that row is one of them; otherwise
  it returns `409 DUPLICATE_FEATURE_ID` with `yamlIndexes`, and nothing
  changes.
- `molbio_lookup_protein`, `molbio_fetch_alphafold`, and `molbio_fetch_pdb` are outbound-network tools and depend on third-party services.
- `molbio_open_in_chimerax` talks to a local ChimeraX REST server, not a remote cloud service.

### Stable identity support

Read and write tools accept name-based addressing as well as exact `path`, stable plasmid `id`, and stable `featureId` fields where applicable. Use the exact fields when duplicate plasmid names exist in the vault.

### Local tool adapters

An MCP agent can submit a disabled config draft; submission does not execute
the proposed command. The HTTP bridge write toggle must be enabled to save the
draft. The user reviews it in **MolBio: Settings: Module manager** and remains
the only person who can approve it (clicking **Approve** probes and
fixture-tests the command on bundled sample input before enabling it). For an existing
module, use `molbio_list_modules` to discover approved adapters and their v2
contract fields, `molbio_probe_module` to get current health and security status,
and `molbio_run_module` to execute with raw input
text, sequence objects, JSON, or a source-bound note range. Each run must use
exactly one of `input`, `sequences`, `json`, or `source`; ambiguous envelopes
are rejected instead of silently choosing one. For reviewed model
adapters that emit `model-sequence-proposal`, use
`molbio_run_model_sequence_proposal` to run the adapter and return the same
read-only preview payload as `molbio_preview_model_sequence_proposal`.
MolBio launches adapters locally through `spawn(..., { shell: false })`, and
MolBio's module runner does not apply adapter output directly to vault notes.
Adapters are process-contained on supported POSIX platforms: macOS denies
forking and Linux uses a private PID namespace. This is not a file/network
permission sandbox; the configured binary still runs with the user's OS
permissions and can perform its own file or network side effects. The bridge
write toggle controls MolBio note mutations, not side effects from the local
command.

Draft submission carries an automatic `idempotencyKey`. If a lost response
returns `COMMIT_STATE_UNKNOWN`, retry the exact same config with the returned
key. The bridge replays the saved response during the same bridge session
for up to 10 minutes after completion.

MCP allows up to 615 seconds for module runs, module operations, and model
adapter previews. This covers the bridge's longest configured run and result
handling. The module continues to use its configured process timeout, and
client cancellation closes the bridge request.

Recommended agent flow:

```text
molbio_health
molbio_submit_module_draft({ "config": { "id": "mafft", "enabled": false, "agentEnabled": false } })
molbio_get_module_draft({ "draftId": "<returned draft id>" })
Tell the user to click Review in the MolBio notice; wait for the user's decision.
molbio_list_modules
molbio_probe_module({ "id": "mafft" })
molbio_run_module({
  "id": "mafft",
  "sequences": [
    { "name": "sample_a", "sequence": "ATGCGTACGTAGCTAGCTAG" },
    { "name": "sample_b", "sequence": "ATGCGTACGTACTAGCTAG" }
  ],
  "saveReport": false
})
```

Use `saveReport: false` for module runs when bridge writes are off or when the
agent should only inspect stdout/stderr. If `saveReport` is omitted, MolBio will
try to persist an operation report when bridge writes are enabled.

`molbio_run_module` returns `outputText` and any distinct `stdout` and `stderr`.
The tool budgets 32 KiB for `outputText` and 4 KiB each for distinct `stdout`
and `stderr`, measured as the bytes inside their encoded JSON strings. Larger
fields return a prefix. Check `outputPreview.<field>.complete` before using a
field as a complete result. `originalCharacters` counts UTF-16 code units and
`originalBytes` counts UTF-8 bytes before previewing. When a nonempty field
duplicates another, `outputPreview.<field>.sameAs` names the field holding its
text. The tool omits the Markdown `preview` and lists any oversized
`typedResult`, `warnings`, or `errors` in `omittedFields`.

If `report.saved` is true, open `report.path` for the complete module output.
Reports support up to 1 MiB of output. For larger output, use an artifact export
workflow. When a run exceeds the report cap, the bridge returns the execution
result with `report.saved: false` and a reason. The direct HTTP and operation
routes return the full response fields when they fit. A response that exceeds
both the report cap and the transport limit uses the compact fields. Source-bound
FASTA slices include `fastaSource` with the input identifier, coordinate space,
and topology. Use `source.start` and `source.length` to map query positions back
to the source note, including ranges that cross the origin.

An adapter can return a `model-sequence-proposal`. MolBio keeps a proposal in
preview: `molbio_run_model_sequence_proposal` returns it, and
`molbio_apply_model_sequence_proposal` changes a note only after you pass the
proposal and the revision that you read.

These model proposal tools also accept exact plasmid `path` and stable plasmid
`id` addressing. For `molbio_run_model_sequence_proposal`, pass the adapter id
as `moduleId` when also supplying target plasmid `id`.

`molbio_run_model_sequence_proposal` is preview-only. It requires local module
execution enabled, an enabled `agentEnabled` module, JSON output, and
`outputArtifactTypes` containing `model-sequence-proposal`; it does not require
bridge writes. It accepts `motifConstraints` (`constraints` is an alias) and
an optional `range.featureId` for a supplied range. A top-level `featureId`
is used when the range omits its feature ID. The response includes the adapter
`proposal` JSON so a reviewed
candidate can be passed to `molbio_apply_model_sequence_proposal`. All apply
intents require the whole-note revision from `molbio_read_plasmid` as
`expectedRevision` and retain source-range drift checks. Apply returns the new
plasmid `revision` and `reportSaved`. When the decision report saves, `reportPath`
links to it. A `reportError` describes a report that could not be written after
the sequence edit committed. Private source notes produce private reports.
An `idempotencyKey` supports replay of a guarded request.

To add an MSA adapter before exposing it to MCP clients:

1. In Obsidian, open **MolBio: Settings: Module manager**.
2. Choose **More → Add alignment templates (MSA)**.
3. Set `commandPath` to the absolute binary path from `command -v mafft`,
   `command -v muscle`, or `command -v clustalo`.
4. Probe and test the adapter in the UI.
5. Enable the adapter for local UI use.
6. In the module's **Edit** form, turn on **Allow agent exposure when enabled**
   only after reviewing the command, args, input binding, output format,
   timeout, and report behavior, then confirm **Expose to agents** in the dialog.

See [the custom modules guide](https://github.com/jvogan/obsidian-molbio/blob/main/docs/custom-modules.md) for adapter JSON,
MSA templates, and the full review checklist.

---

## Troubleshooting

### "Cannot reach Obsidian plugin"

- Obsidian is not running, the MolBio plugin is disabled, or the bridge has not
  been enabled in MolBio settings.
- The bridge port was changed. Set `MOLBIO_BRIDGE_URL` to match the configured port.
- Localhost traffic is being blocked by host firewall or endpoint security software.

### "Cannot read the MolBio bridge token file" or HTTP 401

- Start or restart the bridge in Obsidian to issue a fresh token. A token file
  can remain after an interrupted shutdown.
- Confirm `MOLBIO_BRIDGE_URL` uses the same port as Obsidian.
- If the processes have different temporary directories, set the same absolute
  `MOLBIO_BRIDGE_TOKEN_FILE` when launching Obsidian and the MCP server.
- Do not copy a token into long-lived config: it rotates on bridge restart.

### "Write endpoints require allowWrites to be enabled"

- In MolBio settings, turn on **Allow write access via HTTP bridge**. Writes are disabled by default.

### "Bridge returned HTTP 404"

- The requested plasmid was not found. Prefer `molbio_list_plasmids`, or supply exact `path` / stable `id` if duplicate names exist.

### "UniProt / AlphaFold / RCSB request failed"

- Those failures come from upstream services, not from the local bridge runtime.
- Retry later, verify internet access, or test the same lookup from the MolBio UI to confirm the upstream dependency is reachable.

### Server does not appear in the MCP client

- Use an absolute path to `molbio-mcp.js`.
- Restart the client application after changing its MCP config.
- Run `node molbio-mcp.js` manually to inspect stderr for startup errors.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `MOLBIO_BRIDGE_URL` | `http://127.0.0.1:7474` | Base URL for the local MolBio HTTP bridge. |
| `MOLBIO_BRIDGE_TOKEN_FILE` | Derived from OS temp directory and bridge port for loopback only | Absolute path to the rotating token file. MCP rejects group/other permission bits on macOS/Linux but does not validate the file/folder DACL on Windows. Keep the path protected and outside the vault/repository. Remote bridges must set this explicitly if they do not use `MOLBIO_BRIDGE_TOKEN`. |
| `MOLBIO_BRIDGE_TOKEN` | unset | Session-only current token override. Discouraged for persistent client configuration because it does not follow rotation. |
| `MOLBIO_ALLOW_REMOTE_BRIDGE` | unset | Set to `1` only for a trusted remote bridge using `https://`; loopback-only HTTP remains the default. |
| `MOLBIO_TEAM_TOKEN_FILE` | unset | Absolute path to a Team inventory credential file for `molbio_team_inventory`, sent as `X-MolBio-Team-Token`. On macOS and Linux, MCP checks ownership and rejects group/other permission bits; on Windows it does not verify ACLs. Keep the file outside the vault and repository. |
| `MOLBIO_VAULT_ID` | unset | Optional vault identifier (1–128 characters matching `[A-Za-z0-9._:-]`) sent as `X-MolBio-Vault-Id`. The bridge refuses requests with HTTP 409 `VAULT_MISMATCH` if a different vault holds the port. |
| `MOLBIO_VAULT_NAME` | unset | Optional vault name sent URL-encoded as `X-MolBio-Vault-Name` when `MOLBIO_VAULT_ID` is set; used to name the expected vault in `VAULT_MISMATCH` errors. |
| `MOLBIO_CLIENT_ID` | `mcp-server` | Client identifier (1–64 characters matching `[A-Za-z0-9._:-]`) sent as `X-MolBio-Client` for activity provenance (`mcp` for the default `mcp-server`, or `http-bridge:<clientId>` for custom IDs). Startup fails if the value is invalid. |
| `MOLBIO_MCP_SCHEMA_ONLY` | unset | Set to `1` to import `EXPOSED_TOOLS` without starting the stdio transport or loading `undici` (used by tests). |

---

## Architecture

```text
MCP client
  -> stdio JSON-RPC
molbio-mcp.js
  -> authenticated HTTP fetch (rotating runtime token)
127.0.0.1:7474
  -> vault reads/writes
Obsidian + MolBio plugin
```

The MCP server is stateless. It does not cache vault contents or store sequence data between calls.

## Digest preview and save

`molbio_digest` (HTTP `POST /plasmids/:name/digest?path=...`) defaults to
`write:false`. Pass `enzymes` or `savedEnzymeSet`, optional `outputName`, and
optional substrate controls: `methylationContext` (`unknown`, `dam-methylated`,
`dam-unmethylated`) and/or `hostMethylation:{dam:boolean,dcm:boolean}`.
False/false means none; true/false dam; false/true dcm; true/true dam + dcm.
Explicit dam controls must agree. Unrecognized body fields return HTTP 400.

Preview returns the exact full-note `sourceRevision` (also `revision`),
`parentTargets`, fragment calculation, planned `reportPath`/`gelPath`, and
`previewReceipt`. Repeat the unchanged request with `write:true` and that receipt.
The receipt binds the target, full source revision, enzymes/set and methylation
controls, output name and both planned artifact paths. It expires after ten
minutes and works once. Changed, moved or removed sources return 409
`SOURCE_CHANGED`; occupied outputs return 409 `OUTPUT_CHANGED`; altered,
expired or replayed receipts return 409 `PREVIEW_RECEIPT_STALE`.

A save requires bridge writes enabled. It creates the same Markdown report
(in the configured report folder) and checksum-verified gel PNG in
`MolBio/Exports` as the UI's **Save digest result**, then records one Activity event
on the source linking both artifacts. Report/image/Activity failure rolls back
the newly created artifacts. A successful save returns HTTP 201, `saved:true`,
`output` with the saved revision, `reportPath`, `gelPath`, and `artifacts`.
HTTP commits support `Idempotency-Key`; MCP supplies one for commit calls.
Private sources can be previewed, but saving them requires **Include private
data** in the digest dialog. Bridge saves refuse those sources with HTTP 422
`DIGEST_FAILED`. Public saves omit excluded private labels from the report,
gel and planned filenames, and display a “Left out” notice.

`molbio_find_orfs` (HTTP `GET /plasmids/:name/orfs`) accepts `minLength`
(default 50 aa), `geneticCode` (tables 1, 2, 4 and 11) and
`allowAlternativeStarts` (default false). Defaults match the ORF finder: table
11 for a bacterial plasmid or vector (a table-11 CDS, a bacterial or vector
source, or a circular pUC, pET or pBR), otherwise table 1. The response is
`{minLengthAa, geneticCode, allowAlternativeStarts, orfs}`, naming the values
used. HTTP booleans are exactly `true` or `false`. Unsupported tables and
malformed booleans return 400. Table 11 plus alternative starts uses bacterial
initiators.

`molbio_import_fasta` (HTTP `POST /import/fasta`) uses an explicit topology
argument first, then an exact `[topology=circular]` or `[topology=linear]`
header tag, and otherwise defaults to `linear`, matching the import modal. It
returns the `topology` used. A value other than `linear` or `circular` returns
400; ordinary prose such as `non circular read` is not a topology tag.

## Primer design and trace import

`POST /primers/design` (`molbio_design_primers`) is read-only and works with
bridge writes disabled. Supply `{path}` or `{id}` for the plasmid, and either
`featureId` or `range:{start,end}` (1-based, inclusive). Optional `options`:
`targetTm` (60), `tmTolerance` (3), `minProductSize` (100),
`maxProductSize` (3000), `lengthRange` ([18,27]), and
`primersAtRegionEnds` (false). The dialog's edge adjustment, endpoint mode,
ranking and closest-pair fallback apply. Endpoint mode places one primer at each end of the region
and uses `targetTm`, `tmTolerance` and `lengthRange`; `minProductSize` and
`maxProductSize` apply to flanking mode. The response contains `pairs` (including each primer's `quality.tm`,
`quality.gc` as a fraction, and warnings), `range`, `warnings`, `sourcePath`,
`revision`, and one `saveRequests` entry per pair.

Save a selected `saveRequests[i]` unchanged with `POST /primers`, sending the
preview's revision as `If-Match`. MCP: pass the save request plus
`expectedRevision` to `molbio_add_primer`. This adds both `primer_bind`
features atomically to the source map and records Activity. Missing revisions
return 428; stale ones return 409. The single-primer library form
`{name,sequence,purpose?,note?}` uses the library revision.

`POST /sanger/parse` (`molbio_parse_sanger_trace`) only parses bytes.
The parse and trace-detail responses flag damaged traces with `untrusted: true`.
`POST /sanger/import` (`molbio_import_trace`) previews and saves the Import
dialog's companion note and original trace bytes. Supply either a vault-relative
`path` to an existing `.ab1`/`.abi`, or `{ab1Base64,fileName}`. Optional fields:
`name` (Save as, without extension), `referencePath` (explicit reference note;
null clears a prior link), `collision` (`cancel`, default; `rename`; `overwrite`).
No reference is inferred from the active note. A vault trace stays at its
existing path; base64 bytes save under `Sanger/`. Companion notes use `Sanger/`.

Preview with `write:false` (default). Review `note`, `notePath`, `tracePath`,
`summary` and the returned `previewReceipt`. Repeat the same request with
`write:true` and that receipt to save. Preview works with writes disabled;
commit requires writes enabled. The receipt works once, expires in ten minutes,
and binds the request, exact bytes, reference revision and destination state.
Changed inputs or occupied destinations require another preview (409).
`cancel` returns `cancelled:true` on a collision without writing; `rename`
keeps both; `overwrite` updates only importer-owned note fields, keeping manual
text and the note ID. Binary overwrite uses the UI's `modifyBinaryIfRevision`
capability; if unavailable, choose rename. If companion creation fails, the
binary mutation is compensated under the same byte/revision guards as the UI.
A completed import records one `import-ab1` Activity event on its companion.
`GET /health` advertises these workflows in `workflows`.

### Whole-plasmid pairwise and Sanger alignment

`molbio_align` (`POST /align`) accepts up to **20,000 bp per sequence** in global
or local mode, with the dialog's exact scoring and traceback. Whole circular
plasmid notes use the same origin proposal and score check as the dialog.
`molbio_align_sanger_trace` (`POST /sanger/align`) searches the **whole reference**
with local alignment; the selected read and reference must each fit the same
20,000 bp cap. Larger inputs return `422 SEQUENCE_TOO_LONG` without truncation.
Reference coordinates, variants and coverage use the complete reference.
Both routes yield during long calculations and stop when the client disconnects.
Like the Sanger viewer, `/sanger/align` trims low-quality trace ends at Q20
before it aligns. Set `qualityTrim` to another Phred threshold, or 0 to keep
every base call. A `region` is aligned as given unless `qualityTrim` is set.
The response's `qualityTrim` gives the threshold and the raw trace bases
aligned, for example `{ threshold: 20, start: 31, end: 487 }`, with
`untrimmed` naming the reason when a trace without quality values, or one the
trim would empty, is aligned untrimmed.

Sanger verdicts follow the review in the Sanger alignment view. `reviewedSpan`
(for example `"31..487"`) limits the verdict and its coverage to those
reference bases. On a circular reference, `"32..11"` crosses the origin.
The `placement` field gives the status, reason and any competing locus in
`alternative`. Both `startA`/`endA` and
`placement.alternative.readStart`/`readEnd` use 1-based inclusive positions
in the original trace on either strand. Ambiguous and unknown placements cannot
verify a span.
Without an explicit span, the span is the one feature named as an insert,
or else the whole reference; `verification.reviewedSpan` reports the span used.
`verification.differences` retains all observed sites, including those outside
the span, as `231:A>T`, `231:A>-` (deletion), or a complete insertion allele
such as `230:->G` or `230:->AA` (insertion after base 230).
`verification.outsideReviewedSpan` identifies differences outside the
span. Send `decisions: [{ difference, decision: "accepted" | "rejected",
reason? }]` to accept a clone change or reject it. The route records the caller
and time with each decision. A read error needs another read that calls the
reference base, so this one-read route refuses `read-error` with
`READ_ERROR_UNSUPPORTED`; record it in a Sanger alignment review. Alignment
substitution/indel counts report the observed calls.
A fully covered review with resolved differences reads, for example,
"Verified over Insert 31..487, 1 accepted difference". A rejected or unlisted
difference inside the span keeps "Differences found". The verdict also names
any differences outside the span. Omit a prior decision to withdraw it on the
next assessment; the UI provides the same action through **Review again**.

Sanger binary-size and parser allocation limits apply before alignment.

### Original GenBank imports

`molbio_export_genbank` accepts `representation: "current" | "original"` (default
`"current"`); HTTP uses `GET /plasmids/:name/genbank?representation=original`.
Imports with unsupported multipart annotations retain the complete decoded input
in a `molbio-genbank-original` fence outside the editable plasmid block. The
archive preserves BOM, line endings and trailing whitespace exactly. Its JSON
header stores version 1, the unrendered count and original text length; the raw
record follows unchanged inside a fence longer than any backtick run in it.

Original export returns that text unchanged and excludes later edits. Current
export uses modeled annotations only. HTTP supplies the omission/original warning
in `X-Molbio-Genbank-Disclosure`; MCP returns it as a separate text item after the
file text. A note without an archive returns `NO_GENBANK_ARCHIVE` for original
export. Derived records do not inherit the archive.

### Read-only multipart GenBank annotations

A multipart annotation is a GenBank feature with a `join(...)` location: one
feature made of separate segments. Plasmid detail reads return `multipart` separately from `features`, with `multipartStatus`,
`multipartCount`, `multipartPartCount` (active parts) and `annotationCount` (ordinary features
plus active multipart records). `featureCount` excludes the whole-record source feature,
as Workbench and library counts do. Detail reads include multipart ids, names, keys,
strands and parts; qualifiers are available in `feature` on the extraction/translation response.
Exact local non-overlapping joins retain their original order, including trans-spliced
and mixed-strand joins. Mixed-strand records include `partStrands`, applied per part
before the outer `strand`; the same fields appear on extraction responses. Multipart records have no `start`,
`end` or `yamlIndex`. Use their stable `featureId` with `molbio_translate_feature` or
`molbio_extract_feature_fasta`; numeric indices select ordinary features only.
The read-only HTTP routes are `GET /plasmids/:name/features/0/translate?featureId=mbj_…`
and `GET /plasmids/:name/features/0/fasta?featureId=mbj_…` (plus exact `path`/`id` selectors).
The `0` in these paths is a placeholder; `featureId` selects the record.
Minus-strand extraction reverse-complements the complete concatenation. Translation
applies `codon_start` once and refuses unsupported or conflicting coding qualifiers.

The persisted DNA/topology/annotation binding is checked when notes reopen. A mismatch
makes the multipart collection inactive with an explanation; it never silently rebinds.
Multipart mutations return `READ_ONLY_MULTIPART`. A sequence edit outside every part shifts
the parts and keeps them active; an edit inside a part or an intron drops that record to
archive-only, with a notice in the preview and result. Rotation, reverse complement,
site-directed mutagenesis, codon optimization, ligation, Gateway, Gibson and Golden Gate
refuse multipart sources at their boundaries.
PCR, selection export, feature CSV and protein consequences are available with a
disclosure that multipart annotations are not carried into their results.
Export the original or delete the `multipart:` line from the plasmid block; the original stays in the archive. Original-import export
keeps the imported bytes; current GenBank export includes active joins and discloses
only remaining archive-only annotations.


### MSA strand and circular origin

`molbio_run_external_msa` / `POST /msa/external` uses the configured external
aligner with the same `alphabet`, `reference`, `noReference`, and per-row
`circular`, `region`, and `orientation` fields as `molbio_msa`. External runs
require bridge write access.

`molbio_msa` / `POST /msa` aligns the input named by `reference` as row 1,
or the first input when `reference` is absent; strand and origin are
prepared against that row. The same set of inputs gives the same alignment
in any order. Each DNA
input accepts `orientation: "auto"` (default), `"forward"` (keep as supplied),
or `"reverse-complement"`. Auto changes strand only when shared 20-mers
strongly favor the reverse complement. Whole circular inputs can set
`circular: true`; the shared UI/bridge rule rotates only when both origin
flanks together align better, allowing indels. Protein inputs are never
auto-complemented.

`noReference: true` (not with `reference`) aligns without a reference row
(matching **Reference: None** in **Multiple-sequence alignment (MSA)** and
**Reads only (live consensus)** in **Build Sanger MSA**). Strand and origin follow the longest input, rows
return in input order, `comparedWith` is `"consensus"`, and `rows` compares
each row with the consensus. Input order then changes no column or number.

The response's `inputAdjustments` records each input's name, applied
orientation and zero-based rotation **after** orientation. The dialog shows
these changes in the sources and results, and records them in saved notes,
aligned FASTA/Clustal identifiers, Newick labels, and report exports.

`rows` gives each row's `length`, `substitutions`, `gaps` (gap residues),
`coverage`, `identity` and `identityWithGaps` against row 1 (or the consensus
with `noReference`). `identity` counts matching definite residues over columns
where both rows have a definite residue, excluding gaps and ambiguity; it is
`null` when there is nothing to compare. This is the dialog's Identity and
the saved table's Identity. `identityWithGaps` counts matches over the compared
span, including a gap opposite a definite residue as a difference. A partial
linear read uses its overlap. A whole circular or protein row includes missing
ends in that span. `identityWithGapsComparedPositions` gives the denominator,
excluding shared gaps and ambiguity. When it is zero, the saved table shows an
em dash and the bridge keeps its numeric fallback of `1` for the reference
and `0` for other rows. The top-level `identity` gives the fraction of columns
that match in every row, excluding columns with ambiguity. With no comparable
columns, the bridge keeps `identity: 0` and all conservation scores are zero.

Each sequence can also take `region: {start, end}` (inclusive, 1-based). The
bridge extracts that region before alignment and returns its coordinates in
the labels. A `start` greater than `end` wraps the origin only with
`circular: true`. A linear sequence with a wrapping region fails with
`422 MSA_FAILED` and the range to enter instead.

### Readable input and privacy refusals

Registered report validation and missing artifact sources return HTTP 422
`INVALID_INPUT` with a readable `error`. Public export privacy refusals return
422 `EXPORT_PRIVACY_REFUSED` with `error`, `reason`, `sourcePath`, and optional
`target`. Unexpected operation failures return 500 `OP_FAILED`.
`POST /plasmids` refuses repeated feature ids with 400 `DUPLICATE_FEATURE_ID`.

Inventory overwrite dry runs return HTTP 200 with rejected rows in `errors[]`
(`field: "revision"`) and `skipped[]` (`reason: "revision-check-failed"`); those
rows are excluded from `created[]`. A transaction that disagrees with the CSV is
reported with `field: "transaction"` and `reason: "transaction-check-failed"`. Both preview entry points require current
`expectedRevisions` for existing targets. Transaction drafts additionally return
`transactionsByRow` keyed by CSV row number (2 for the first data row). Pass it
with `expectedRevisions` and `clearFieldsByRow` to bulk-import preview and commit:
the import journals the stock and its exact transaction history together.
Ordinary CSV changes record the same adjustment/move/status history as the form.
History failure rolls back stock; interrupted recovery retires unchanged history
as `transaction-state: "rolled-back"`, preserving externally edited records.

Batch map comparison, digest and find-site responses include `complete` and
`unreadablePaths`; `errors[]` carries the same parse message as a detail read.
A 200 partial result has `complete:false`: its common/unique cutters cover only
the resolved subset. If no requested source resolves, compare/digest return
422 `PARSE_ERROR` when a source is unreadable, otherwise 404 `NOT_FOUND`, with
`complete:false`, `unreadablePaths`, and `errors`.

ORF responses contain `{minLengthAa, geneticCode, allowAlternativeStarts, orfs}`.
An inline response holds at most 2,000 ORFs and 400,000 aa of protein sequence.
A larger scan returns 422 `RESULT_TOO_LARGE`. When a longer minimum length fits,
the response adds `suggestedMinLengthAa` and a `minLength=…` retry in `error`,
with the same genetic code and initiator options.

Ambiguous plasmid names and ids return 409 `AMBIGUOUS_PLASMID` or `AMBIGUOUS_ID`
with `candidates: [{id, name, path}]`; `matches` holds the same list.
Use one candidate's exact path or id on the next call.
