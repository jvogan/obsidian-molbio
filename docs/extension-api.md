# Extension API v1

While MolBio is loaded, use `window["molbio.api.v1"]` or `app.plugins.plugins.molbio.api`. The v1 object exposes `version: "1.0.0"`, `pluginVersion`, `isReady`, and `whenReady()`. It includes the v0 methods `listPlasmids()`, `getPlasmid(path)`, `getPlasmidRecord(path)`, and `repairDuplicateFeatureIds(path, expectedRevision)`. The v0 object is available through `window["molbio.api.v0"]`.

Call `on(event, callback)` to subscribe. Call the returned function to unsubscribe.

| Event | Callback payload |
| --- | --- |
| `ready`, `unload` | None |
| `active-file` | Vault path or `null` |
| `selection` | `{ path, start, end, length }` with 1-based inclusive coordinates |
| `operation` | `{ name, status, outputPaths }` |

On load, the window dispatches `molbio:ready` with the v1 API in `event.detail`. Listen for this event if your extension loads before MolBio. Register Home sections and row actions again after MolBio reloads.

## Minimal Obsidian plugin

```ts
import { Plugin } from "obsidian";

interface MolBioApi {
  version: string;
  whenReady(): Promise<void>;
  on(event: "active-file", callback: (path: string | null) => void): () => void;
  registerOperation(operation: {
    name: string;
    description: string;
    httpMethod: "GET" | "POST";
    requiresWrites: boolean;
    inputSchema: Record<string, unknown>;
    execute: (input: unknown, app: unknown, context?: unknown) => unknown | Promise<unknown>;
  }): () => void;
}

export default class ExamplePlugin extends Plugin {
  private molbioCleanup: (() => void) | null = null;

  async onload() {
    const connect = async (api: MolBioApi) => {
      this.molbioCleanup?.();
      if (api.version.split(".")[0] !== "1") return;
      await api.whenReady();
      const offFile = api.on("active-file", (path) => console.log("MolBio file:", path));
      const unregister = api.registerOperation({
        name: "example-count-letters",
        description: "Count letters in supplied text",
        httpMethod: "POST",
        requiresWrites: false,
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        execute(input: unknown, _app: unknown, _context?: unknown) {
          const text = (input as { text: string }).text;
          return { count: text.length };
        },
      });
      const cleanup = () => { offFile(); unregister(); };
      this.molbioCleanup = cleanup;
      this.register(cleanup);
    };

    const readApi = () => (window as unknown as Record<string, MolBioApi | undefined>)["molbio.api.v1"];
    const onReady = (event: Event) => { void connect((event as CustomEvent<MolBioApi>).detail); };
    window.addEventListener("molbio:ready", onReady);
    this.register(() => window.removeEventListener("molbio:ready", onReady));
    const api = readApi();
    if (api?.version.startsWith("1.")) await connect(api);
  }

  onunload() { this.molbioCleanup?.(); }
}
```

`execute(input, app, context?)` returns a result or a promise. `app` provides vault access and `context` carries caller metadata. Register operations under names your extension owns. To replace your own registration, pass `{ replace: true }`. Built-in operation names are reserved. Call the returned disposer or use `unregisterOperation(name)` when you remove an extension operation.

## Home sections

`registerHomeSection({ id, title, render(containerEl, ctx) })` adds a section after MolBio's built-in sections, in registration order. Use `<plugin-id>:<name>` for each ID. MolBio rejects duplicate or reserved IDs. `ctx.app` is the Obsidian app, and `ctx.refresh()` requests a debounced Home refresh. `render` can return a disposer or a promise of one. MolBio calls the disposer when the rendered page is replaced or closed. Registration and disposal refresh an open Home in place.

```ts
const api = (this.app as any).plugins.plugins.molbio.api;
const unregister = api.registerHomeSection({
  id: "my-plugin:recent-results",
  title: "Recent results",
  render(containerEl: HTMLElement, ctx: { app: import("obsidian").App; refresh(): void }) {
    const button = containerEl.createEl("button", { text: "Refresh results" });
    button.addEventListener("click", ctx.refresh);
    return () => button.removeEventListener("click", ctx.refresh);
  },
});
this.register(unregister);
```

Built-in section IDs are `projects`, `continue`, `start-new-work`, and `browse-libraries`. Home shows **Projects** when the vault has a project. A failed extension section shows a short error line without interrupting Home.

## Row actions

`registerRowAction({ id, title, icon?, surfaces?, when?, run })` adds a menu item after the existing items in a separate section. Use `<plugin-id>:<name>` for each ID. MolBio rejects duplicates. To limit the action to specific menus, pass `library`, `notebook-home`, or `home` in `surfaces`. The default includes all three. `when(file, ctx)` determines whether to show the item. If it throws, MolBio hides the item. `run(file, ctx)` receives the selected Obsidian `TFile`. MolBio logs errors from this callback. Both callbacks receive `{ app, surface, source, leaf? }`.

```ts
const api = (this.app as any).plugins.plugins.molbio.api;
const unregister = api.registerRowAction({
  id: "my-plugin:copy-path",
  title: "Copy vault path",
  icon: "copy",
  surfaces: ["home", "library"],
  run(file: import("obsidian").TFile) { void navigator.clipboard.writeText(file.path); },
});
this.register(unregister);
```

Use Obsidian’s `file-menu` event to add an item to file menus across Obsidian. MolBio rows also fire that event.

## CSS attributes

Home sections have `data-molbio-section="<id>"`. File rows attached through MolBio's shared conventions have `data-molbio-row="library|notebook-home|home"` and `data-path="<vault-relative-path>"`.

```css
/* Hide one Home section. */
[data-molbio-section="browse-libraries"] { display: none; }
```

## Source-bound HTTP cloning

Enable bridge reads to preview a workflow. Enable bridge writes to save. Pass the bearer token with HTTP requests. See [bridge authentication](../mcp-server/README.md#bridge-authentication).

| HTTP POST route | MCP tool | Source input |
|---|---|---|
| `/site-directed-mutagenesis` | `molbio_site_directed_mutagenesis` | Template `path` or `id`, `expectedRevision`, and one `mutation` |
| `/simulate-pcr` | `molbio_simulate_pcr` | Template and forward/reverse primers |
| `/gibson-assembly` | `molbio_gibson_assembly` | Ordered `fragments` with `path` and optional `region` |
| `/gateway-reaction` | `molbio_gateway_reaction` | `reaction` of `BP` or `LR`, `donorPath`, and `destinationPath` |
| `/operations/golden_gate_create_construct` | `molbio_golden_gate_create_construct` | Ordered `parts` with `sourcePath` and optional `sourceRange` |

1. Send `write: false` to preview. If the workflow returns multiple PCR products, set `productIndex` to the product you want to save. The index starts at zero and defaults to zero.
2. Check the result, source revisions in `parentTargets`, and proposed output path. Golden Gate previews can require warning acknowledgment.
3. Send the same inputs with `write: true` and the unchanged `previewReceipt`. The receipt expires after 10 minutes and is single-use. If the receipt is stale or a source or destination changes, preview again.

For site-directed mutagenesis, pass the template’s strong full-note revision as `expectedRevision` in the JSON body. A missing revision returns `428 REVISION_REQUIRED`. Malformed and stale revisions return `400 INVALID_REVISION` and `409 REVISION_CONFLICT`, respectively.

Gibson source regions use 1-based inclusive coordinates. Set `strand: -1` for the reverse complement. A range that crosses the origin requires a circular source. Golden Gate extracts the selected region from the source note and checks that any supplied core sequence matches the region.

Saved products record the source paths and revisions in `molbio-source-revisions` and `molbio-input-sources`. A changed, renamed, or deleted source can return HTTP 409 with `SOURCE_CHANGED` or `OP_SOURCE_CHANGED` and the affected `sourcePath`. A conflicting destination or expired receipt also requires a fresh preview. For request fields and save options, see the [MCP tool reference](../mcp-server/README.md).

For direct writes to existing records, use the revision returned by the corresponding read. HTTP requests send it in `If-Match`. MCP requests pass it as `expectedRevision`. Missing and stale preconditions return `428 REVISION_REQUIRED` and `409 REVISION_CONFLICT`. Sequence and feature edits accept the matching preview receipt where the preview returns one.

| Write target | Revision read |
| --- | --- |
| Plasmid rename, deletion, feature or coordinate change, or source Activity update | `GET /plasmids/:name` or `molbio_read_plasmid` |
| Update an existing primer library | `GET /primers` or `molbio_list_primers({includeRevision:true})` |
| Update custom restriction enzymes or saved enzyme sets | `GET /restriction/enzymes` or `GET /restriction/enzyme-sets`, or the matching MCP list tool |

An absent primer library can be created without a revision. MolBio checks its existence again during the write.

## Read-only feature translation

`GET /plasmids/:name/features/:yamlIndex/translate` translates one feature. Pass a 0-based YAML index or select a stable `featureId`. For a joined annotation, use `featureId`. Use `path` or construct `id` to select the exact note. The MCP equivalent is `molbio_translate_feature`.

The response includes the protein, length, translation mode, applied rules, source path, and strong revision. A terminal `*` counts toward the length. CDS translation uses the annotated `/codon_start`, `/transl_table`, and partial ends. Defaults are codon start 1 and table 1. Supported tables are 1, 2, 4, and 11. For other features, MolBio translates frame +1 on the feature’s strand with the standard code.

Invalid or conflicting CDS qualifiers return `422 INVALID_CDS`. A missing feature returns `404 FEATURE_NOT_FOUND`. A feature without sequence returns `400 NO_SEQUENCE`. For raw range translation, use `POST /plasmids/:name/translate` or `molbio_translate`.
