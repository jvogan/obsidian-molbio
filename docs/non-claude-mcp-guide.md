# Connect an MCP client to MolBio

MolBio's Model Context Protocol (MCP) server lets a client such as Codex,
Antigravity, Gemini CLI, Grok Build, or Muse Code call tools in your
Obsidian vault. The server translates standard input and output requests into
authenticated HTTP calls to the MolBio plugin.

## Architecture

The HTTP bridge listens on loopback and uses `http://127.0.0.1:7474` by default.
The bridge and **Allow write access via HTTP bridge** are both off by default.
MCP clients launch the separate `mcp-server/molbio-mcp.js` script.
On Windows, Node's mode and owner checks do not validate ACLs, so MolBio
cannot verify who can read the bridge token file. The bridge and
Team inventory are unsupported in a shared or untrusted multi-user Windows
installation.

## Write review

For an operation that uses a preview receipt, run the preview, read its
result, then pass the returned `previewReceipt` unchanged when you commit
with the same inputs. Inventory bulk import previews with `dryRun: true`.
Project export previews with `write: false`.

A receipt expires after 10 minutes or one use. A changed request, changed
source, or expired or spent receipt requires another preview. The bridge
reports `PREVIEW_RECEIPT_REQUIRED` for a missing receipt and
`PREVIEW_RECEIPT_STALE` for an invalid receipt. When a commit consumes a
receipt and then fails, preview again before retrying.

For a direct write that requires a revision, read the target first. Pass the
revision unchanged in `expectedRevision` for MCP or the `If-Match` header for
HTTP. A missing revision returns `REVISION_REQUIRED`. A stale revision
returns `REVISION_CONFLICT`.

- For plasmid edits or Strategy Canvas, get the source revision from
  `molbio_read_plasmid` or `GET /plasmids/:name`.
- For an existing primer library, get its revision from
  `molbio_list_primers` with `includeRevision: true` or from the
  `GET /primers` response's `ETag`.
- For an operation that requires an output revision, also pass the
  current revision of the file you intend to replace.

### Joined GenBank annotations

The `multipart` collection lists supported joined features separately
from ordinary `features`. Pass the joined feature's `featureId` to
`molbio_translate_feature` or `molbio_extract_feature_fasta` to read an
annotated join. Read `multipartChanges` in a sequence-edit preview to see
which records shift and which return to the original import archive.
[Joined GenBank annotations](user-guide.md#joined-genbank-annotations)

## Setup

1. Install MolBio and open your vault. The manual install zip includes the MCP
   server. [Install MolBio](../README.md#install)
2. Run **MolBio: Settings: Set up agent access** to open the **HTTP bridge**
   settings, then turn on **Enable HTTP bridge**. Use **Copy URL** and **Copy auth path** in
   **Bridge status** to get the current address and authentication file path.
3. With Node.js 26 or later, open the server's `mcp-server` folder in a
   terminal and run `npm ci`.
4. Register the server in your client. Turn on
   **Allow write access via HTTP bridge** if you intend to change vault notes.

## Selected operations

`GET /operations` lists registered HTTP operations with their paths, input
schemas, and write and revision requirements. In MCP, inspect a tool's
`inputSchema` for the accepted fields.

| Use | MCP tool |
| --- | --- |
| Read a plasmid and its revision | `molbio_read_plasmid` |
| Find vault conflicts | `molbio_find_conflicts` |
| List plasmid features | `molbio_feature_inventory_build` |
| Preview or write an operation report | `molbio_operation_report_create` |
| Preview or write a project export | `molbio_export_package_materialize` |

Generated files such as strategy canvases use a suffixed path on collision
by default. Inventory bulk import uses its own `onConflict` policy.
[Inventory bulk import](inventory-guide.md#bulk-import-from-csv-or-spreadsheets)

## Client setup

Each client launches the server as a local (stdio) process: the command is
`node`, and the argument is the absolute path to `mcp-server/molbio-mcp.js`.
Replace the script path with the path to your copy of the server. Use
`MOLBIO_BRIDGE_URL` and `MOLBIO_BRIDGE_TOKEN_FILE` to select the vault's
bridge explicitly, especially when you run multiple vaults. Replace the token
path with the result of **Copy auth path**.

The `codex mcp add`, `gemini mcp add`, and `grok mcp add` commands in
[Registering with MCP clients](../mcp-server/README.md#registering-with-mcp-clients)
register the server from the command line.

### Codex

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.molbio]
command = "node"
args = ["/path/to/mcp-server/molbio-mcp.js"]

[mcp_servers.molbio.env]
MOLBIO_BRIDGE_URL = "http://127.0.0.1:7474"
MOLBIO_BRIDGE_TOKEN_FILE = "/path/to/bridge-token-file"
```

### Antigravity

Add this to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "molbio": {
      "command": "node",
      "args": ["/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474",
        "MOLBIO_BRIDGE_TOKEN_FILE": "/path/to/bridge-token-file"
      }
    }
  }
}
```

### Gemini CLI

Add this to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "molbio": {
      "command": "node",
      "args": ["/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474",
        "MOLBIO_BRIDGE_TOKEN_FILE": "/path/to/bridge-token-file"
      }
    }
  }
}
```

Gemini CLI removes inherited environment variables with `TOKEN` or `KEY` in
their names before it starts an MCP server. Set `MOLBIO_BRIDGE_TOKEN_FILE` in
`env`, as shown. A value exported in your shell does not reach the server.

### Grok Build

Add this to `~/.grok/config.toml`:

```toml
[mcp_servers.molbio]
command = "node"
args = ["/path/to/mcp-server/molbio-mcp.js"]
env = { MOLBIO_BRIDGE_URL = "http://127.0.0.1:7474", MOLBIO_BRIDGE_TOKEN_FILE = "/path/to/bridge-token-file" }
```

### Muse Code

Add this to `~/.config/muse/settings.json` (or `$XDG_CONFIG_HOME/muse/settings.json`, keeping `"schema_version": 1` at the root):

```json
{
  "schema_version": 1,
  "mcp_servers": {
    "molbio": {
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/mcp-server/molbio-mcp.js"],
      "env": {
        "MOLBIO_BRIDGE_URL": "http://127.0.0.1:7474",
        "MOLBIO_BRIDGE_TOKEN_FILE": "/path/to/bridge-token-file"
      },
      "enabled": true
    }
  }
}
```

### Another client

Register the same program, arguments, and environment variables using that
client's stdio server settings.

## Common patterns

### Build a Connections Center neighborhood

Pass a vault-relative `targetPath` to `molbio_connections_center_build`.
The operation reads the vault and returns the graph with its `byLens` views.
Use `molbio_notebook_connections_build` to merge graphs you supply.
[Connections Center guide](connections-center-guide.md)

### Prepare an inventory item

`molbio_inventory_item_register` prepares a Markdown draft and a suggested
vault path. Use `molbio_inventory_bulk_import` to preview and write an import.
[Inventory guide](inventory-guide.md)

### Query features and reports

Use `molbio_feature_inventory_build` to inspect plasmid annotations. To
record an operation, call `molbio_operation_report_create` with `write: true`.
[Tool inputs and outputs](../mcp-server/README.md)

## Bridge credentials

Keep the token file outside the vault and repository. The token rotates
when the bridge restarts. On macOS and Linux, keep the token file readable
only by your account. Run the bridge from a trusted desktop account so other
people cannot use your account to reach your vault.
[Security model](../SECURITY.md)

## See also

- [MCP server setup and tools](../mcp-server/README.md)
- [Codex MCP documentation](https://developers.openai.com/codex/mcp)
- [Antigravity MCP documentation](https://antigravity.google/docs/mcp/)
- [Gemini CLI MCP documentation](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)
- [Grok Build MCP documentation](https://docs.grok.com/build/features/mcp-servers)
- [Muse Code MCP documentation](https://dev.meta.ai/docs/muse-code/extending)
- [Data handling](../PRIVACY.md)
- [Companion plugins](companion-plugins.md)
