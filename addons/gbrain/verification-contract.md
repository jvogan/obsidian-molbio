# GBrain source verification contract

Use the [setup guide](README.md) to create a local source and run the checks.
This document describes the evidence returned by the add-on.

| Check | What success means |
| --- | --- |
| `verify` | `publishReady: true` means the local pages match their manifest. The check makes no request to GBrain. |
| `native-connect --apply` | The dedicated source is registered and the MolBio schema pack is active. Connect copies zero pages. |
| `native-sync --apply` | The add-on checked the policy and access before copying pages, then read back the indexed pages and checked the source again. |
| `native-verify` | A fresh read of the source, citations, permissions and withdrawals matches the local publication and its ingestion ledger. The command returns an observation receipt. |
| `verify --require-ingestion --source ID --evidence FILE` | The supplied receipt matches this source, publication and generation. The offline check rejects missing, stale or inconsistent evidence. |

The receipt expires after one hour. `ingestionReady` and `postSyncAccepted`
describe a completed sync. Neither authorizes the next sync. The receipt and
ledger are editable local files. Protect them and rerun the live checks after
any change in permissions, source, publication or runtime.

## Before copying pages

`verifyNativePreSyncAccess` requires the exact source, generation, profile,
visibility, reviewed privacy policy and two distinct authenticated OAuth
client IDs. The allowed reader must be able to inspect the source. The denied
reader must be refused both page listing and search. Only the manifest's
approved files go into the snapshot. For a shared inventory vault, use Team
memory on the hub so it can check stocks against the team record.

The local adapter requires an isolated PGLite home with embeddings disabled.
It neither loads `.env` files nor passes provider credentials in its child
environment. Sync is scoped to one source with extraction, embedding and
Git pull disabled. The snapshot has no remote. Access checks use temporary
HTTP services bound to `127.0.0.1`.

`managePersistence: true` permits GBrain to claim the snapshot and activate
managed writes. The runtime must be free of unrelated filesystem sources and
private pages. The ownership token stays in GBrain's Git-ignored metadata.
The ledger records only a digest of that file.

## Reading back the index

The adapter records the indexed Git commit, page revisions and content hashes.
It compares the title, type, metadata and Markdown with the approved pages.
Tags are compared as sets because the runtime can return them separately and
in a different order. A stale tag blocks acceptance. A page or tag removed
locally can remain searchable until withdrawal is verified.

The [read-only verifier](src/remote-verification.mjs) accepts
`verifyRemoteProjection(output, adapter, {sourceId, allowedPrincipal, deniedPrincipal})`.
The adapter declares `readOnly: true`, lists the read routes it checks in
`deletionSurfaces` and provides these methods.

| Method | Required observations |
| --- | --- |
| `inspectSource({sourceId})` | `complete`, `sourceId`, canonical `projectionPath`, current `generation`, current `receiptHash` and `sourceAccessEnforced: true`. |
| `readAs({sourceId, principal})` | `complete`, `sourceId`, the authenticated `principal` and all `documents`. Each document includes `relativePath`, MolBio `sourceId`, original `sourcePath`, projected `sha256` and `generation`. The denied reader must show `accessDenied: true`, no documents and `deniedRoutes` covering all declared read routes. |
| `findDeletedAs({sourceId, principal, tombstones})` | `complete`, `sourceId`, the authenticated `principal`, `checkedPaths` covering every withdrawn path and empty `remainingDocuments`. |

The top-level `sourceId` names the GBrain source. Each document's `sourceId`
names a MolBio record. The [local adapter](src/native-gbrain.mjs) checks the
actual source commit and indexed pages against its ledger before reporting
the corresponding generation and hashes. An adapter must report incomplete
pagination as `complete: false`. The verifier checks for missing or extra
documents and rereads the local manifest after all source checks.

## Limits of withdrawal

Git deletion can leave pages accessible through `include_deleted`. The local
adapter requires explicit approval to purge recoverable rows when narrowing
scope. It binds each purge to a revision and request ID, records the result
and checks direct reads, recovery reads, versions with bodies, raw data,
chunks and keyword search. A truncated or unverifiable search cannot establish
withdrawal. See [Withdraw pages](README.md#withdraw-pages).

The tested configuration used [GBrain 0.60.654.0](https://github.com/garrytan/gbrain/tree/eb74799ee8d3debeea34cdd7cd2f30a3406e11af)
with Bun 1.4.4, a fresh local PGLite database and two OAuth clients. For a new
deployment, use sample data first. Check the citations, correct a record and
verify the new value, then withdraw the record and check both readers.
These local checks cannot establish access for actual teammates on other
devices, validate a hosted deployment or prove erasure from Git history,
other copies, backups, provider logs or database storage.
