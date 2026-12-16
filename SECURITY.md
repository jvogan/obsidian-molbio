# Security

## Reporting a vulnerability

Use [GitHub’s private reporting form](https://github.com/jvogan/obsidian-molbio/security/advisories/new).
Keep security details out of public issues. If the form is unavailable, you
can ask in [Issues](https://github.com/jvogan/obsidian-molbio/issues) how to
reach the maintainer privately without describing the problem.

Include your MolBio and Obsidian versions, operating system, installation
method, and a short description of the impact. Describe how to reproduce
the problem with a sample vault. If the bridge, MCP server, or a module was
involved, say which permissions were enabled, including write access and
module visibility to agents.

Leave out credentials, vault names, local paths, private notes, patient data,
proprietary sequences, and unpublished work. Summarize errors in your own
words. Even the bridge’s `/health` response includes the vault name.

**Best-effort acknowledgement target** — within 7 days.

## Supported releases

Security fixes target the latest published version on
[GitHub Releases](https://github.com/jvogan/obsidian-molbio/releases).
Until the first release is published, please report the source commit you
tested. If MolBio appears in **Settings → Community plugins → Browse** in
Obsidian, you can also install it there.

## Local security model

- The MolBio HTTP bridge binds to `127.0.0.1` only.
- The bridge is disabled by default. Enable it only when you want local agent,
  MCP, or scripted access. The four permissions are stored together in
  device storage for this vault path. Synced settings cannot turn them on.
  Reconnect once after upgrading from a release with synced permissions.
  Turning the bridge off clears the additional grants. Revocation blocks new
  requests. It cannot undo operations already performed or recall sent data.
- Every non-preflight request requires a per-start bearer credential containing
  256 bits of randomness. Its runtime-file path defaults to the OS temporary
  directory. On macOS and Linux, the bridge creates the token file with mode
  `0600`, and MCP rejects group/other permission bits. The bridge issues a new
  token on each start. On a clean shutdown it tries to delete the token file
  if the file is unchanged. An interruption can leave the file behind.
  For a custom token location, choose an unused path on a filesystem that
  supports hard links. MolBio uses an empty hidden `.molbio-bridge-*.owner`
  file beside the token to recognize it after an interrupted shutdown.
  A pre-existing unmarked file is left intact. If you encounter one after
  upgrading, choose a new path for both the bridge and the MCP server.
- The standalone MCP server derives the default runtime-token path from its
  bridge URL and reads the file for each request, so normal bridge restarts do
  not require storing a token in MCP configuration. Use
  `MOLBIO_BRIDGE_TOKEN_FILE` only when the two processes cannot see the same
  default temporary directory. Ensure the resolved default and any override
  are protected absolute paths outside the vault and repository. When
  `MOLBIO_TEAM_TOKEN_FILE` is set to an explicit absolute path, the standalone
  MCP server also reads that credential file and sends its token on
  `/team-inventory/` bridge requests.
- Browser-originated requests remain restricted to Obsidian's
  `app://obsidian.md` origin. A client-name header is provenance metadata only;
  it is never accepted as authentication or as an authority bypass.
- Bridge writes, local module runs, and outbound network fetches are disabled by default. You must explicitly turn on **Allow write access via HTTP bridge** before external tools can modify vault notes, run a configured external aligner, or (with a team token) invoke bridge-triggered Notion actions; **Allow local module runs via HTTP bridge** before external tools can run agent-visible modules; and **Allow outbound network fetches via HTTP bridge** before external tools can run protein or structure lookups (opening a structure in local ChimeraX requires both write access and outbound network fetches).
- The MCP server is a thin proxy over that bridge. It does not expose the vault on its own; by default it connects only to a loopback bridge and inherits the bridge's authentication and write gating.
- The MCP server rejects non-loopback `MOLBIO_BRIDGE_URL` values by default.
  `MOLBIO_ALLOW_REMOTE_BRIDGE=1` is a trusted-debug-only override that permits a
  non-loopback `https://` bridge URL (requiring `MOLBIO_BRIDGE_TOKEN` or an
  explicit `MOLBIO_BRIDGE_TOKEN_FILE`), not a public network deployment mode.
- On macOS and Linux, runtime-file permissions separate OS users, but a
  malicious process already running as the same OS user may still be able to
  read that user's files. On Windows, Node's mode and owner checks do not
  validate ACLs. MolBio relies on each file/folder DACL, typically inherited,
  without verifying it for bridge tokens, Team inventory credentials, team
  policy, or member signing keys. The bridge and Team inventory are therefore
  unsupported in shared or untrusted multi-user Windows installations. Do not
  enable the bridge on an untrusted shared desktop session on any platform.
- Custom MolBio modules are trusted local commands configured by the user. They
  run as direct child processes through `spawn(..., { shell: false })`. Normal
  workflow runs require verification and explicit enablement, and agent runs
  also require the per-module agent exposure toggle. Verification actions —
  **Probe**, **Test Adapter** (or guided-setup test), and clicking **Approve**
  on an agent-submitted draft — execute the configured command while the module
  is still disabled. For hosted-model or remote adapters configured with a live
  endpoint and allowlisted API token, **Test Adapter**, guided-setup test, and
  draft **Approve** contact that endpoint with bundled sample input (no vault
  data) and the configured token before enablement. Agent-visible modules can
  execute while bridge note writes are off, so expose only reviewed adapters.
  MolBio's module runner does not apply module output directly to notes; durable
  MolBio outputs go through MolBio report and save flows. However, the
  configured executable itself still runs with your normal OS permissions and
  can read files, write files (including vault notes), or use the network
  directly, even when bridge writes are off.
- The Agent terminal runs each command that you type through your login shell
  (`$SHELL -lc`, macOS and Linux only), in the vault folder, with your normal OS
  permissions. The shell inherits Obsidian's environment, which can include
  credentials. The terminal saves commands, paths, selections and transcripts by default
  under `<configDir>/plugins/molbio/agent-runs/`. Turn off **Save run history**
  under **Agent runs → Run settings and storage** to keep future run records
  in memory. Status entries, temporary launch files and command-created files
  are separate. Launch folders contain context and prompt files. MolBio checks
  for launch folders older than 72 hours the next time it creates one. Closing
  the terminal dialog leaves commands running. Use **Stop** to end a command.
  Use only trusted commands. The built-in **Model preview**
  preset asks for confirmation. An edited or pasted shell command can
  contact services directly.
- The Team inventory hub keeps plaintext recovery records, including linked
  Markdown revisions, under `~/.local/state/obsidian-molbio/team-inventory/`.
  Retired device folders can contain identity material and recovery records.
  Protect them and any backups with the same care as the live folder.
- MolBio does not download or install external tools. You install aligners and
  similar programs yourself, outside Obsidian, and Module Manager only detects
  them. Bundled helper scripts (`gc-skew-report` and `ro-crate-packager` plus a
  manifest on macOS and Linux, and the Linux `aries-protein` Python and
  `crisprscore-crisprater` R wrappers) are written to `module-helpers/` outside
  the vault only when you click their install buttons in Module Manager or add
  those recipe drafts in Module Manager or the CRISPR guide dialog. Installing a
  script does not execute it. Normal workflow and agent runs require tool setup,
  verification, and explicit enablement; **Probe**, **Test Adapter** (or
  guided-setup test), and agent-draft **Approve** run the configured command
  during verification before enablement.
- On macOS and Linux, local modules are process-contained and fail closed when
  the required OS boundary is unavailable: macOS denies process forking
  (`/usr/bin/sandbox-exec`) and also inspects a configured binary's signing
  identity with `/usr/bin/codesign` during review and execution, while Linux
  uses a private user/PID namespace (`unshare`) whose remaining processes die
  with the adapter. On Windows,
  agent-visible modules are disabled (fail closed) because this runner does not
  establish Job Object containment for child processes; manual local modules run
  directly without process containment and use `taskkill /T` only when
  terminating a timed-out or stopped run.
  This is not a general permission sandbox. The configured binary still runs
  with the user's normal OS permissions and may read files, write files, or use
  the network according to that binary's own behavior. Bridge write gating
  controls MolBio bridge mutations only; it does not prevent side effects
  performed by the local command itself. Prefer reviewed absolute-path wrapper
  scripts for any adapter exposed to agents.

## Network-backed features

Most plugin operations are local. You or an authorized agent can initiate a
network request. The bridge switches govern agents' access through MolBio.
They do not restrict commands you run directly or the network access of
programs you approve. The following integrations can contact third-party services.

- NCBI BLAST (`blast.ncbi.nlm.nih.gov`)
- NCBI E-utilities (`eutils.ncbi.nlm.nih.gov`: accession fetch, taxonomy, operon context)
- Addgene URL import (`addgene.org`, `*.addgene.org`)
- UniProt lookup (`rest.uniprot.org`)
- AlphaFold DB lookup (`alphafold.ebi.ac.uk`)
- RCSB Protein Data Bank lookup (`search.rcsb.org`, `data.rcsb.org`, `files.rcsb.org`)
- ESMFold structure prediction (`api.esmatlas.com`)
- STRING interaction lookup (`string-db.org`)
- EMBL-EBI QuickGO term lookup (`www.ebi.ac.uk`)
- Crossref DOI lookup (`api.crossref.org`) on Article import, Module Manager DOI lookup, or guided-setup test, **Test Adapter**, and agent-draft **Approve** on the DOI module (which send the bundled sample DOI `10.1093/molbev/mst010`, no vault data, before enablement)
- GitHub Releases download of CRISPR reference and *E. coli* regulatory data when no readable, verified local copy (matching the expected size and SHA-256) is available (`github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`)
- Biohub (`biohub.ai`) receives a bundled sample protein (`MSHIQR` or masked `M_HIQR`, no vault data) and your configured Biohub API key on **Test Adapter**, guided-setup test, or agent-draft **Approve** (before enablement), and receives your selected protein sequence and Biohub API key when you run an enabled ESM-C or ESM3 module.
- NVIDIA (`health.api.nvidia.com`, `integrate.api.nvidia.com`) receives a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data) and your configured API key on **Test Adapter**, guided-setup test, or agent-draft **Approve** (before enablement) when the Evo 2 module points at NVIDIA's hosted API instead of a local NIM, and receives your selected DNA and API key on enabled runs.
- Carbon endpoints (`huggingface.co`, `*.endpoints.huggingface.cloud`, `router.huggingface.co`, `api-inference.huggingface.co`, `hf.space`, or a configured OpenAI-compatible URL) receive a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data), the test prompt, and your configured API token (`Authorization: Bearer`) on **Test Adapter**, guided-setup test, or agent-draft **Approve** (before enablement), and receive your selected DNA or RNA sequence (or full construct DNA including flanks for infill), task prompt, and API token when you run an enabled Carbon module.
- Notion (`api.notion.com`): the optional Notion add-on sends requests during **Connect** on the Team inventory **Notion** tab or through the bridge, even if connection fails.

[PRIVACY.md](./PRIVACY.md) states what each service receives and when.

The UI prompts before BLAST submission and protein structure lookup so it is explicit when identifiers or sequences are leaving the vault. A saved BLAST choice can skip that prompt; **MolBio: Settings: Reset BLAST consent** restores it.
