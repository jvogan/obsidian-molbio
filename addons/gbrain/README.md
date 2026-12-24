# MolBio GBrain add-on

Team memory in Obsidian writes selected notes as Markdown pages. You can read
those pages without installing anything else. This optional command-line tool
can also write pages, check them and index them for keyword search in a
separate local [GBrain](https://github.com/garrytan/gbrain) database. The
vault remains the source of truth. Confirm current stock levels and locations
in MolBio.

## Install the add-on

Use `molbio-gbrain-0.1.8.zip` from the [MolBio release](https://github.com/jvogan/obsidian-molbio/releases/tag/0.1.8)
or the matching public source checkout. The plugin ZIP comes separately.
Check the download's SHA-256 and byte count against the add-on line in
`obsidian-molbio-0.1.8-checksums.txt`. Run `shasum -a 256 molbio-gbrain-0.1.8.zip`
and `wc -c < molbio-gbrain-0.1.8.zip` to get both values. Extract outside the
vault. Keep `LICENSE` and the entire `addons/gbrain/` tree together.

With **Node.js 26.15.1 or later** and npm, run these commands from the folder
containing `addons/`. Use the same shell throughout the examples.

```sh
npm ci --prefix addons/gbrain --ignore-scripts
helper="$PWD/addons/gbrain/bin/molbio-gbrain.mjs"
node "$helper" help
```

## Check a first page

Start with a private working directory outside the vault and any synced folder.
The examples use a macOS or Linux shell. Save the printed path for later.

```sh
umask 077
work=$(mktemp -d "$HOME/molbio-gbrain.XXXXXXXX")
echo "$work"
```

**If you already wrote pages in Obsidian**, set `pages="/absolute/path/to/pages"`
using the **Output folder** and skip to the verification command below. For a
shared inventory vault, write pages on the team hub with **MolBio: Team memory:
Preview and write GBrain pages…**. The CLI refuses raw vault projection when
`_molbio/team-inventory.json` exists because a synced stock note may differ
from the accepted team record.

**For a standalone example**, create a demo note and preview the export.

```sh
pages="$work/pages"
mkdir "$work/demo"
printf '%s\n' '---' 'molbio-kind: project' 'molbio-id: demo-atlas' \
  'title: Atlas project' '---' > "$work/demo/Atlas.md"
node "$helper" project --vault "$work/demo" --output "$pages"
```

Expect one projected page. Check the warnings and scope before applying.

```sh
node "$helper" project --vault "$work/demo" --output "$pages" --apply
```

**Verify either output** and read the generated Markdown before indexing.

```sh
node "$helper" verify --output "$pages"
```

`publishReady: true` means the pages match the local manifest.
`ingestionReady: false` is expected without evidence from an index.
You can stop here. None of the steps above starts GBrain.

### Choose what leaves the vault

- **Coordination** (default) includes titles, source paths, IDs, tags, links
  and structured fields such as stock amounts. It omits bodies and sequence
  fields. Both profiles exclude private and restricted notes.
- **Knowledge** (`--profile knowledge`) adds redacted bodies. It removes
  credential-like lines, provenance blocks and private references. Recognized
  sequences are withheld by default, including marked alignment data.
  A block marked `sequence-diagram` or a phrase after a sequence label
  can resemble sequence data. Check the preview for removals. Your original
  notes stay unchanged. Unmarked protein text can remain.
  Review every page. `--include-sequences`
  opts into sequence text in Knowledge only.
- For a personal vault, replace `"$work/demo"` with the vault path. By default
  `project` considers all eligible notes. To limit it, add `--scope-file FILE`
  to both preview and apply. Use one exact vault-relative path per line, such
  as `Projects/Study.md`. An empty list leaves existing output untouched.
  Managed export copies stay excluded unless you add `--include-exports`.
- Use a new, empty output folder for each selection. Narrowing an existing
  selection can remove pages. See [Withdraw pages](#withdraw-pages).

## Set up local search

The following optional steps use one dedicated PGLite database on one machine.
They require **Git at `/usr/bin/git`** and **Bun 1.4.4** (tested version).
Use the [tested GBrain revision](https://github.com/garrytan/gbrain/tree/eb74799ee8d3debeea34cdd7cd2f30a3406e11af)
from the official repository. The ZIP contains the MolBio schema pack and
helper. Install GBrain separately. Skip the npm package named `gbrain`.

### Create a fresh local connection

If you already have a dedicated connection, set `connection` to its absolute
JSON path and [review the sync](#review-sync-and-search). Otherwise, install
the pinned runtime and preview setup. Stop if any command fails.

```sh
bun_path=$(command -v bun)
bun --version
git clone https://github.com/garrytan/gbrain.git "$work/gbrain"
git -C "$work/gbrain" checkout --detach eb74799ee8d3debeea34cdd7cd2f30a3406e11af
(cd "$work/gbrain" && bun install --ignore-scripts --frozen-lockfile --production)
node "$helper" setup-local --output "$pages" --work-dir "$work/local" \
  --runtime-source "$work/gbrain" --bun "$bun_path"
```

The preview checks paths and published pages without running GBrain. Review
the scope and destination. Use absolute paths. The parent of `--work-dir`
must exist. Use the actual directory path, avoiding symlinks. The directory itself must be **new**. Keep it outside the
vault, pages, runtime checkout and synced folders.

```sh
node "$helper" setup-local --output "$pages" --work-dir "$work/local" \
  --runtime-source "$work/gbrain" --bun "$bun_path" --apply
connection="$work/local/connection.json"
```

Setup verifies the clean checkout, initializes PGLite, installs the schema
pack and registers an empty source. It creates two read-only clients to test
allowed and denied access. Keep `$work/local` private. It holds the credentials,
snapshot, ledger and database. If interrupted, preserve that folder and retry
with a new directory.

Check for `ingestedPages: 0` and `approved: false`. The connection includes the
reader IDs and current generation. [Review the sync](#review-sync-and-search)
before copying any pages.

<details>
<summary>Manual alternative for a dedicated runtime</summary>

Use this instead of `setup-local` after installing the pinned runtime above.
Start with a fresh home without personal sources, providers or a running
GBrain service.

```sh
mkdir "$work/state"
molbio_runtime() (
  cd "$work/state" || exit 1
  env -i HOME="$work/state" PATH="$(dirname "$bun_path"):/usr/bin:/bin" GBRAIN_HOME="$work/state" \
    GBRAIN_SWEEP=0 "$bun_path" --no-env-file "$work/gbrain/src/cli.ts" "$@"
)
molbio_runtime init --pglite --no-embedding --db-only --path "$work/state/brain.pglite" \
  --search-mode conservative --non-interactive --json
```

### Register the empty source

This creates a draft connection with absolute paths. `managePersistence: true`
authorizes GBrain to claim the source and activate managed writes for this
dedicated runtime. Keep the snapshot, database, ledger and credentials outside
the vault and the pages folder. The helper creates a private Git repository for
the snapshot with no remote.

```sh
connection="$work/connection.json"
node --input-type=module - "$work" "$pages" "$bun_path" <<'JS'
import { writeFileSync } from 'node:fs'
const [, , root, output, bunPath] = process.argv
const sourceId = 'molbio-team'
const connection = {
  runtime: { bunPath, cliPath: root + '/gbrain/src/cli.ts', home: root + '/state' },
  sourceId, output, snapshot: root + '/snapshot', ledgerPath: root + '/ledger.json',
  managePersistence: true,
  allowedCredentials: root + '/allowed.json', deniedCredentials: root + '/denied.json',
  policy: {
    approved: false, sourceId, allowedPrincipal: '', deniedPrincipal: '',
    expectedGeneration: '', profile: 'coordination', visibility: 'team',
    privacy: 'reviewed-redacted'
  }
}
writeFileSync(root + '/connection.json', JSON.stringify(connection, null, 2), { flag: 'wx', mode: 0o600 })
JS
node "$helper" doctor --connection "$connection"
node "$helper" native-connect --connection "$connection"
```

Check the paths, source and page count. A missing pack is normal on first
use. Connect installs and validates `schema-pack/pack.yaml` and binds it to the
source. To install the pack separately, run `node "$helper" install-pack
--connection "$connection" --apply`.

```sh
node "$helper" native-connect --connection "$connection" --apply
node "$helper" native-status --connection "$connection"
```

Look for `ingestedByConnect: 0` and then `readyForAccessReview: true`.

### Create two read-only clients

The first client can read `molbio-team`. The second can read only the empty
`default` source and checks that access to `molbio-team` is denied. Run this
once in the dedicated runtime. It writes private files with mode `0600` and
prints only client IDs. Keep secrets out of the connection file and logs.

```sh
molbio_reader() {
  molbio_runtime auth register-client "molbio-$1" --grant-types client_credentials \
    --scopes read --source "$2" --federated-read "$2" |
  node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs"
    const response = readFileSync(0, "utf8")
    const clientId = response.match(/Client ID:\s+(\S+)/)?.[1]
    const clientSecret = response.match(/Client Secret:\s+(\S+)/)?.[1]
    if (!clientId || !clientSecret) throw Error("Client registration failed")
    writeFileSync(process.argv[1], JSON.stringify({ clientId, clientSecret }), { mode: 0o600, flag: "wx" })
    console.log(process.argv[1], clientId)
  ' "$work/$1.json"
}
molbio_reader allowed molbio-team
molbio_reader denied default
```

In `connection.json`, copy the client IDs into `policy.allowedPrincipal`
and `policy.deniedPrincipal` respectively. Fill in `policy.expectedGeneration`
using the current generation from the sync preview below.

</details>

### Review, sync and search

Preview the sync before approving any pages.

```sh
node "$helper" native-sync --connection "$connection"
```

1. Check the source, pages, `reviewedGeneration`, `policyApproved` and `removalPaths`. For removals,
   follow [Withdraw pages](#withdraw-pages) before applying.
2. Open `connection.json` in a text editor. Check the reader IDs,
   `expectedGeneration`, profile and visibility under `policy`. The demo uses
   `coordination` and `team`. Set `approved` to `true` only after review.
3. Run the commands below. Replace `Atlas` with a title keyword for your own
   pages. The apply step checks both clients before copying approved pages.

```sh
node "$helper" native-sync --connection "$connection" --apply
node "$helper" native-verify --connection "$connection" > "$work/receipt.json"
node "$helper" verify --output "$pages" --source molbio-team \
  --evidence "$work/receipt.json" --require-ingestion
node "$helper" native-query --connection "$connection" --query Atlas
```

Check for `ingestionReady: true` and a verified citation to `Atlas.md`.
The receipt lasts one hour and covers one generation. Repeat the review and
sync with a new `expectedGeneration` after rewriting pages. A citation reports
the last verified index state. The vault may have changed since then.

In Team memory, choose **Options → Destination → GBrain**. In **Connect to
GBrain**, set **GBrain add-on folder** to the absolute path of `addons/gbrain`
and **Connection file** to the JSON above. The plugin only copies commands.
Paste the commands from **Copy all** into an interactive terminal. They pause
before sync. Check the preview and type `SYNC` to proceed. Policy approval
is still required.

The helper uses temporary listeners on `127.0.0.1`, with embeddings, extraction,
model calls and Git pull/push disabled. Other GBrain setups can send text to
providers and incur charges. Hosted databases and shared team servers are
outside this helper's scope. See the [verification contract](verification-contract.md).

## Withdraw pages

A local write or deletion cannot withdraw an indexed page by itself.

- **Local files.** Check the preview's removal list. For CLI removal, repeat
  `project` with `--generation` set to `publicationPlan.previousGeneration`
  and `--apply`. An unreviewed removal can leave the output marked stale.
  For local-only withdrawal of all pages, preview `revoke --output "$pages"`
  and repeat with `--generation` set to `reviewedGeneration` and `--apply`.
- **Selected indexed pages.** After the local write, preview `native-sync`.
  Check its `removalPaths` against the prior ledger and the new manifest.
  Copy that exact array into `policy.removalPaths`. Set `allowScopeRemoval` and `purgeWithdrawnIndexRows`
  to `true` only after reviewing that list. Update the generation,
  sync and verify again. A Git deletion alone can leave recovery reads available.
- **Entire indexed source.** Preview `node "$helper" native-revoke --connection
  "$connection"`. Review all removals before repeating with `--generation` set
  to that preview's `reviewedGeneration` and `--apply`. This revokes both the
  local pages and their derived index entries. If interrupted, preview again
  and retry with the current generation. Verify the result. Git history,
  backups, exports, other copies and physical database remnants can persist.

**Removed tags may still be searchable.** Use lists of strings or
comma-separated strings for tags. GBrain can return distinct tags in a
different order. A missing, changed or extra tag fails the readback check.
If incremental sync retains an old tag, the ledger stays pending and citations
remain unverified. Inspect the indexed page and restrict access until you
verify withdrawal. Keep the original publication and ledger for recovery.

## Recover an interrupted write

Check `node "$helper" status --output "$pages"`. For an interrupted write,
preview `node "$helper" recover --output "$pages"` and repeat with `--apply`
after review. Edited pages, untracked files, symlinks or a damaged manifest
can block writes. Preserve the folder and investigate before retrying. Keep
sibling `.NAME.molbio-recovery-UUID` folders private. They can contain older
confidential data. Never index the parent folder or the vault itself.
