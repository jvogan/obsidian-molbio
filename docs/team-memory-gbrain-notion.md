# Team memory and Notion

Team memory writes selected vault notes as Markdown pages to a folder you choose
outside the vault. The Notion add-on gives your team a stock request queue and
can publish a copy of accepted stock records. The team hub records stock
changes. [Team inventory](team-inventory-workflow.md)

## Write pages for team memory

You can write and read these pages with just the plugin. The vault remains the
source of truth. Writing pages does not start GBrain or send them anywhere.

1. Run **MolBio: Team memory: Preview and write GBrain pages…**. To start with
   a selection from **MolBio: Export: Share project package…**, review the notes
   in Share and select **Preview pages for team memory…** instead.
2. Choose the scope under **Write**. Select **Notes reviewed in Share** for a
   Share selection. Start with **Coordination**, which omits bodies and sequence
   fields. [Review what each profile includes](../PRIVACY.md#what-the-gbrain-projection-writes).
3. Enter an empty folder outside the vault in **Output folder**. Keep a
   separate folder for each selection. Reusing it can remove earlier pages.
4. Read the page previews and check the skipped notes before selecting
   **Write pages**. Open the output folder to inspect the Markdown.

In a team vault, a stock note appears under **Needs attention** when its file
differs from the team record or has yet to be recorded. A plasmid note can also
be held when its stock list needs review. An admin can review these changes in
Team inventory. [Review outside changes](team-inventory-workflow.md#when-a-stock-note-changes-outside-team-inventory)

A team hub admin can use **Publication status** on the **Team memory** tab
to check a saved publication or recover an interrupted write.

## Search pages in GBrain

For local keyword search, download `molbio-gbrain-0.1.8.zip` from the
[MolBio release](https://github.com/jvogan/obsidian-molbio/releases/tag/0.1.8)
and extract it outside the vault, or use the same version of the public source.
The plugin ZIP and the add-on ZIP are separate. From the folder containing
`addons/`, use Node.js 26.15.1 or later and npm.

```sh
npm ci --prefix addons/gbrain --ignore-scripts
node addons/gbrain/bin/molbio-gbrain.mjs verify --output "/absolute/path/to/pages"
```

Replace the example path with **Output folder**. A result of
`publishReady: true` confirms that the files match their manifest.

1. [Install the pinned GBrain runtime and preview `setup-local`](../addons/gbrain/README.md#set-up-local-search).
   The local index requires Bun and Git at `/usr/bin/git` on macOS or Linux.
   Use a new private directory. Applying setup creates an empty source,
   two read-only clients and a `connection.json` with sync approval off.
2. In **Options**, choose **GBrain** as the destination. Under **Connect to
   GBrain**, set **GBrain add-on folder** to the extracted `addons/gbrain`
   directory and **Connection file** to your JSON.
3. [Preview, approve and verify the sync](../addons/gbrain/README.md#review-sync-and-search).
   Review the pages and approve the policy in the connection file. Paste
   the commands from **Copy all** into an interactive terminal. They pause
   before sync so you can check the preview and type `SYNC` to proceed.

The local PGLite index uses keyword search with embeddings and model calls off.
After changing or withdrawing a note, write the pages again and check the
index separately. A removed tag may still be searchable until verified.

## Notion setup

Set up the request queue before you invite teammates to use it. Review and
apply stock requests on the team hub. A stock amount in Notion reflects the
published copy. [Notion add-on](notion-sync-addon.md)
