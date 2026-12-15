# Team inventory

Set up one team hub to review inventory requests from other computers that
share your vault.

## What team inventory is

Team inventory lets several computers share stock notes in one vault. One
computer, the team hub, applies approved changes and keeps the team record.
Member computers show synced copies of stock notes and send requests for the
hub to review. Obsidian must be open on the team hub to apply a request.

## How it works

Stock notes stay in the vault, and your sync service copies them between
computers. The shared folder `_molbio/team-requests/` inside the vault carries
signed requests and answers. The hub keeps a separate team record and
recovery copies on its own disk. Vault sync does not distribute that record.

Members can send requests through the shared folder or the team's Notion
queue. An MCP client can also submit requests with a team credential.
[Notion add-on](notion-sync-addon.md) · [MCP access](#agents-and-the-mcp-tool)

## Before you start

**The hub saves full Markdown copies of stock notes and linked plasmid
notes outside the vault.** These plain text copies can include private
content anywhere in a note, even when MolBio checks only its stock list.
They remain on disk after you turn team inventory off. Choose a hub and
backup location suitable for that content.

1. Back up the vault.
2. Open **Inventory Health** and resolve unfinished inventory changes.
3. Choose one computer to run the team hub.
4. Make sure your sync service downloads the vault files on each computer.
   [Sync settings](#sync-services-what-to-set)

## Set up the team hub

1. On the hub computer, run **MolBio: Team inventory: Open** in the command
   palette.
2. Enter a name in **Team inventory name**. The name can have up to 160
   characters.
3. Select **Make this computer the team hub**.

During setup, the hub starts saving [recovery copies](#what-each-computer-keeps-for-itself)
and writes `_molbio/team-inventory.json` so other computers recognize the team
when the vault syncs.

If setup stops, select **Resume setup** on the **Review** tab. If a stock note
changed during setup, compare it under **Review interrupted setup** and select
**Record the current note for setup** after checking its contents.

## Add a member computer

### Open the vault on the member computer

1. Let the vault finish syncing to the member computer before opening it in
   Obsidian.
2. Run **MolBio: Team inventory: Open**. Look for **Not joined yet** in the
   status box. If the setup card appears, wait for the team file to arrive
   and reopen Team inventory.

### Ask to join

Anyone with access to the shared folder can read the computer name and
requests. This computer keeps a local list of sent requests. The hub keeps
its own request history even after a member leaves.

1. On the member computer, open **Requests**.
2. Enter a name in **Name for this computer**. The name can have 1 to 60
   characters.
3. Select **Ask to join**. If the hub's details are missing, keep Obsidian
   open on the hub and wait for the folder to sync.
4. Give the **Join code** to the hub admin outside the shared folder.

On the hub, the admin opens **Access** and finds the computer under **Member
computers**. Compare the join code with the person at that computer before
selecting **Codes match: approve**. If the code differs or the computer is
unfamiliar, select **Refuse**. If a row changes or appears during review,
compare its code and select **I compared the new code** before approving.

A member can select **Cancel this request** while waiting for approval. If the
codes differ, cancel and ask to join again. The approval reaches the member
through the shared folder.

### Remove a member computer

1. On the hub, open **Access** and find the computer under **Approved**.
2. Apply any waiting requests you want to keep. Removal declines the
   computer's remaining requests.
3. Select **Remove**.

### Ask again after a refusal or a removal

1. On the member computer, open **Requests** and check **Name for this
   computer**.
2. Select **Ask again** to get a new join code.
3. Give the new code to the hub admin. [Ask to join](#ask-to-join)

### What a member sees

An approved member sees a stock list with amounts from its synced notes and a
**Send a request** form. Check the hub's record for current amounts. Members
can request a use or restock. Apply changes to stock details, register stock,
and review requests on the hub.

### Send requests through Notion instead

After the hub admin sets up a Notion queue and maps the requester's Notion
identity, connect the member computer to Notion and bind it to the queue.
The **Requests** tab then shows **Request a change**. On a member already
approved for shared-folder requests, use **Send a request**.
[Connect a member computer](notion-sync-addon.md#connect-a-member-computer)

## Every day

### Use or restock

1. On the hub's **Requests** tab, choose a stock. **Use…** in Inventory opens
   the form with the stock selected.
2. Under **Change**, select **Use (subtract)** or **Restock (add)**.
3. Enter a positive **Amount** with its unit, such as `5 uL`.
4. Enter a **Reason**.
5. Select **Send for review**. To finish later, select **Save draft** and
   reopen the request with **Edit** under **Drafts**.

### Send a request from a member computer

1. On the member computer, open **Requests** and choose a stock.
2. Under **Send a request**, choose **Use (subtract)** or **Restock (add)**.
3. Enter a positive **Amount** with its unit.
4. Enter a **Reason** of up to 300 characters.
5. Select **Send request**.

The hub lists the request under **Waiting for review** after the files sync.
Its answer reaches the member through the same folder.

### Register a stock or change its details

On the hub, open **Register new item** or **Update** in Inventory and select
**Send for review** after filling in the form. **Dispose** opens **Update**
with the depleted status selected and the amount set to zero. If a send is
interrupted, **Send the same request again** reuses its request ID.

### Preview and apply

1. As an operator or admin, select **Preview** under **Waiting for review**.
2. Check the change, requester, and reason.
3. Select **Apply reviewed change**.

The applied request appears in **History**. If the stock changes after
preview, preview again. If the outcome is uncertain and the button says
**Retry apply**, use it to retry the same reviewed request.

### Correct an accepted change

1. In **History**, select **Correct…** on the request.
2. Enter the correction and select **Send correction for review**.
3. Preview and apply the correction. **History** keeps both requests.

### Decline a request

1. As an operator or admin, select **Decline…** on a waiting, failed, or
   conflicting request.
2. Enter a reason of up to 300 characters.
3. Select **Decline request**. The request ID keeps its declined status.
   To change an accepted request, send a correction.

### What a member sees for its own requests

**Requests from this computer** shows requests sent through the shared folder
and the hub's answers.

- **Sent** or **Waiting** means the request is in transit or awaiting review.
- **Accepted** shows the amount left when the hub applied the change.
- **Declined**, **Not applied**, or **Refused** shows the reason. Read it before
  sending another request.
- **Missing** means neither the request file nor its answer is present. Wait
  for sync, then check the hub's **History**. Send another request only if
  the hub confirms the change is still needed.

**Requests sent from this computer** on a Notion member lists its Notion
requests. If a send lands under **Uncertain sends**, check Notion and confirm
the matching row or retire the request ID before taking further action.

## What the shared folder carries

Files under `_molbio/team-requests/` carry requests and answers.

| File or folder | Contents |
| --- | --- |
| `devices/` | Member join files with the computer name and public key |
| `inbox/<computer ID>/` | Signed requests from that member |
| `outbox/<computer ID>/` | The hub's signed answers for that member |
| `hub.json` | The hub's public signing details |

MolBio checks for files when Obsidian reports a change, during periodic checks,
and when you open or refresh Team inventory. A running hub removes final
answers older than 30 days. Anyone with shared-folder access can read names,
stock paths, amounts and reasons. Anyone with write access can delete or
replace these files. Check the hub's record if a member's answer appears
to change after sync.

## Sync services: what to set

Keep the entire vault available locally on every computer, including the
JSON files under `_molbio/`. If you use Obsidian Sync, enable **Sync all other
types** in **Settings → Sync**, then restart Obsidian.
[Obsidian Sync settings](https://obsidian.md/help/sync/settings)

Wait for the team file before opening Team inventory on another computer.
Use one hub per vault. Stock edits made directly on a synced computer or
phone require review at the hub.
[Review outside changes](#when-a-stock-note-changes-outside-team-inventory)

## When a stock note changes outside Team inventory

A direct edit, move, deletion, or added note can pause requests and publication.
The hub shows the affected note under **Changed outside Team inventory**.

1. On **Review**, select **Compare**.
2. Check **Note now** against **Team record**.
3. Enter a **Review reason**.
4. Choose **Keep the new amount**, **Keep this change**, **Keep the move**,
   or **Keep this stock**, depending on what changed. To replace the current
   note with the team's copy, select **Restore the recorded version**.

An admin keeps or restores changes. A linked plasmid note enters review when
its `inventory-stocks` list changes or when the recorded note moves or goes
missing. Use **Keep this change** for a reviewed plasmid stock-list change.
For a changed or missing transaction note or operation journal, compare it
and restore the recorded version.

### A sync service's copy of a stock note

A conflict copy can carry the same stock ID as the recorded note. Compare the
files on the team hub, then delete the confirmed copy in Obsidian and select
**Refresh**. If the copy contains a stock change you want to keep, send it as
a request. If sync renamed both versions, compare both copies before removing
them and restoring the recorded note.

### Conflicting changes

1. On **Review**, under **Conflicting changes**, compare the stock note.
2. Open **Details** and enter the **Operation IDs** shown in Inventory Health.
3. Enter an **Acknowledgement reason**.
4. Select **Acknowledge these changes** to record your review. To change the
   amount, send a separate request.

## When something stops

### A file has not finished syncing

If a stock file or join request is unreadable during sync, wait for the
download and retry. If the team file arrives after the vault opens, reopen
Team inventory or select **Refresh**.

### The team hub was closed or crashed

If the hub stays disconnected after reopening Obsidian, select
**Reconnect the team hub** when it appears. If MolBio says the plugin
reloaded, quit and reopen Obsidian.

An accepted request stays in **History**. If a request shows **Interrupted**,
select **Recover interrupted requests** before applying another request.
Check its stock note. If **Review** shows the note as incomplete or missing,
select **Compare**, enter a reason, and choose **Restore the recorded version**.
Check the amount before asking the member to send the request again.

If the status box reports an unfinished team record entry, open **Review**,
then **Recovery → Review local records**. Read the repair details before you
confirm **Repair reviewed records**.

### The vault folder was moved or renamed

On the same computer, the hub reconnects when MolBio finds one matching
private state folder and the previous vault path is gone. A copy opened
alongside the original vault opens as a member.

If the vault was moved and the dashboard offers **Reconnect as the team
hub**, select it and confirm **Reconnect** for that vault.

### The vault was last used on a disk that is not connected

For a copy of the vault, reconnect the original disk. For the vault you
moved, select **Reconnect as the team hub**, then **Reconnect**. Reconnecting
makes the open vault the hub, so verify which vault you have open first.

### The team file is missing

On the hub, select **Put the team file back** to resume review of waiting
requests. If turning the team off was interrupted, finish that process on
**Access**. [Turn it off for the team](#turn-it-off-for-the-team)

On a member, wait for sync or ask the hub to restore the file. If the hub
computer is lost, use the member recovery steps.
[The team hub computer is replaced or lost](#the-team-hub-computer-is-replaced-or-lost)

### An old team file comes back

Keep the signed turn-off record, `_molbio/team-inventory-closed.json`, in the
vault. If sync restores the team file for a closed team, open Team inventory
and select **Remove the old team file**. If MolBio asks you to leave the
closed team first, follow the **Leave the team** prompt before removing it.

### The team hub computer is replaced or lost

Run one hub per vault. If you restore a hub computer from a backup, close
Obsidian on the original computer before opening the vault on the replacement.
Two hubs can apply the same request before their answers sync.

If the hub is lost for good, end the team from a member computer. This
removes the shared team file and disconnects that member. It cannot erase
credentials, history or recovery copies on the lost hub. The next team starts
from the stock notes as last synced.

1. On the member, open **Access → Stop using team inventory**.
2. Open **The team hub's computer is gone for good**.
3. Type the team name as shown and select **End this team from this computer**.
4. Set up the replacement team hub. [Set up the team hub](#set-up-the-team-hub)
5. After the team file syncs, use **Join the new team…** if a member still has
   the old team's settings.
6. On each member that uses the shared folder, ask to join again.
   [Ask to join](#ask-to-join)

## Stop using team inventory

**MolBio archives local records when you close or leave a team.** It
removes team token files from `credentials/` on that computer. For members
using shared-folder requests, it also removes the local request key, join
file copy and list of sent requests. Then MolBio renames the
[local folder](#what-each-computer-keeps-for-itself).

- When you **turn off the team on the hub**, the folder becomes
  `<hash>.closed-<UTC timestamp>`. It retains the team history and full note
  copies. The hub's signing secret remains in `device.json`.
- When you **leave or join a replacement team**, the folder becomes
  `<hash>.left-<UTC timestamp>`. It retains the old device settings and any
  saved drafts. A former hub also keeps its team history, full note copies
  and signing secret there.

Treat these folders and backups as private. Local archives have no automatic
expiry. The 30-day cleanup of shared answers does not affect them.

### Turn it off for the team

1. On the team hub, open **Access → Stop using team inventory**.
2. Apply or decline any requests you want to handle yourself. Turning the team
   off declines the remaining requests.
3. Type the team name as shown and select **Turn off team inventory for
   <team>**.

MolBio writes the signed turn-off record and removes the team file. It tries
to remove the team's join and request files, leaving the answers in
`outbox/` for members to read. If turning off stops part way, follow the
recovery instruction in the status box. Members can leave after the turn-off
record syncs.

### Leave on a member

After the turn-off record arrives, select **Leave the team** in the status
box. Stock notes stay in the vault, and you can edit them locally. MolBio
tries to remove this computer's join file, outstanding requests and answers
from the shared folder. Leaving can finish even if that cleanup fails.

If the hub is gone for good and the team file is missing, open **Access**,
type the team name as shown, and select **Leave anyway**. If the team is still
running, wait for the hub to restore its team file before editing stock.

## Agents and the MCP tool

### Credentials

The `molbio_team_inventory` tool uses the HTTP bridge and a team credential.
Issue a credential on the hub's **Access** tab under **For agents: credentials
and connection details**. Choose a role that matches the tasks you want the
client to perform. Set `MOLBIO_TEAM_TOKEN_FILE` in the client's MolBio MCP
configuration to the absolute path of the private credential file. Keep the
file outside the shared vault. [MCP server README](../mcp-server/README.md)

| Palette command | Where |
| --- | --- |
| **MolBio: Team inventory: Copy new operator credential path** | Hub |
| **MolBio: Team inventory: Copy new admin credential path** | Hub |
| **MolBio: Team inventory: Copy new trusted Notion host credential path** | Hub |
| **MolBio: Team inventory: Copy new member request credential path** | Member |
| **MolBio: Team inventory: Copy new trusted member host credential path** | Member |

On macOS and Linux, the loader checks that you own the credential file and
that it denies access to other users. On Windows, Node's mode and owner checks
do not validate ACLs, so MolBio relies on the permissions that the folders
inherit and does not verify them. Restrict access to the credential and
private state folders. The bridge and Team inventory are unsupported in a
shared or untrusted multi-user Windows installation.

### Actions

Read-only actions include `status`, `list`, `preview`, and `compare`.
Enable bridge writes to submit, apply, decline, or recover requests. For
arguments and team role requirements, see the
[MCP server README](../mcp-server/README.md).

### Member computers

An admin can list pending joins with `list-join-requests` and approve a
computer with `approve-device` after comparing the join code with the
member. Pass the compared code as `fingerprint`.

Use a unique `requestId` for each stock change. When retrying a submit, send
the same ID and content. An absolute edit needs the reviewed preview token
and the stock revision. To correct an accepted event, send a request with a
new ID and set `correctsRequestId`.

### Answers

| HTTP status | Meaning |
| --- | --- |
| `400` | The request or one of its values is invalid. |
| `403` | The credential is missing or the role cannot run the action. |
| `409` | The request needs review. |
| `500` | The hub encountered an unexpected error. |

## Notion

The hub can accept requests from a Notion queue and publish a copy of recorded
stocks after review. Use the **Notion** tab to preview intake, publish stock,
and check uncertain writes. [Notion add-on](notion-sync-addon.md)

## Team memory

Team memory writes selected notes as Markdown pages to a folder you choose.
Review the notes listed under **Needs attention** before you share. A stock
note with an unreviewed change, or a linked plasmid note whose stock list needs
review, stays out of the publication. [Team memory](team-memory-gbrain-notion.md)

## What each computer keeps for itself

MolBio keeps a folder for each vault under
`~/.local/state/obsidian-molbio/team-inventory/<hash>/`. The hash comes
from the vault's local path. Keep this folder outside shared sync locations.

| Computer | File or folder | Contents |
| --- | --- | --- |
| Hub and members | `device.json` | Vault path, team and device settings, credential grants and token hashes. The hub's file also holds the secret used to sign answers. |
| Hub and members | `dashboard-drafts.json` | Saved drafts and reviews |
| Hub and members | `credentials/` | Team token files issued on this computer |
| Member using shared-folder requests | `vault-request-key.json` and `vault-join-copy.json` | Private signing key and a copy of the join request |
| Member using shared-folder requests | `vault-sent-requests.json` | Recent requests, including paths, amounts and reasons |
| Hub only | `coordinator/receipts.jsonl` | Requests, decisions and change plans that can include earlier note text |
| Hub only | `coordinator/evidence/` | Full Markdown copies of stock and linked plasmid notes. As changes are applied, copies can also include transaction notes and operation journals. |

When you stop using a team, [some files remain on disk](#stop-using-team-inventory).
A synced vault can also carry MolBio's general settings. Configure the
external aligner, approve local modules, and set BLAST consent on each
computer where you use them. [Local modules](custom-modules.md)
