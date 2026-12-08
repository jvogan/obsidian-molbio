import { registeredNotebookArtifacts } from "../notebook-classify";
import { App, TFile, TFolder } from "obsidian";
import {
  buildArtifactInbox,
  buildAuthoritativeArtifactRecord,
  buildResearchObjectDraftForArtifact,
  artifactInboxStatusAfterFullScan,
  MAX_AUTHORITATIVE_ARTIFACT_BYTES,
  readVaultBinaryWithTimeout,
  readAuthoritativeArtifactRecordRevision,
  scanAuthoritativeArtifactBytes,
  writeAuthoritativeArtifactRecord,
  ArtifactScanError,
  artifactSourcePathReason,
  type ArtifactFileFact,
  type ArtifactInboxItem,
} from "../notebook-artifact-inbox";
import { sha256HexFromBytes } from "../notebook-checksum";
import { firstDoiCandidate } from "../notebook-literature";
import { type ResearchArtifact } from "../notebook-research";
import { isManagedExportPath } from "../notebook-export-root";
import { setButtonDisabledReason, setInlineStatus } from "./ui-utils";
import { confirmCollision, withBusyButton } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";

const ARTIFACT_RECORD_FOLDER = "MolBio Research";
const MAX_RENDERED_ITEMS = 100;
/** A scan shorter than this finishes before Cancel scan appears, so it never flashes. */
const CANCEL_REVEAL_DELAY_MS = 300;

/** Obsidian's button styles set `display`, so the `hidden` attribute alone does not hide a button. */
function setButtonShown(button: HTMLButtonElement, shown: boolean): void {
  button.hidden = !shown;
  button.style.display = shown ? "" : "none";
}

export class ArtifactInboxModal extends MolBioModal {
  private statusEl!: HTMLElement;
  private tableEl!: HTMLElement;
  private refreshBtn!: HTMLButtonElement;
  private cancelBtn!: HTMLButtonElement;
  private items: ArtifactInboxItem[] = [];
  private scanning = false;
  private scanController: AbortController | null = null;
  private scanGeneration = 0;

  constructor(app: App) {
    super(app, { title: "Artifact inbox" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-artifact-inbox-modal");

    // one row: the status at the left, Rescan at the right. No lede, and no Close beside the dialog's own close.
    const toolbar = this.contentEl.createDiv({ cls: "molbio-notebook-detail-actions" });
    this.statusEl = toolbar.createDiv({ cls: "molbio-notebook-stats" });
    this.refreshBtn = toolbar.createEl("button", {
      text: "Rescan",
      attr: { type: "button", "aria-label": "Rescan vault for unregistered artifacts" },
    });
    this.refreshBtn.addEventListener("click", () => void this.scan());
    this.cancelBtn = toolbar.createEl("button", {
      text: "Cancel scan",
      attr: { type: "button", "aria-label": "Cancel scan: Cancel artifact inbox scan" },
    });
    // Cancel scan exists only while a scan runs; an idle one read as enabled.
    this.cancelBtn.disabled = true;
    setButtonShown(this.cancelBtn, false);
    this.cancelBtn.addEventListener("click", () => this.cancelScan());

    this.tableEl = this.contentEl.createDiv({ cls: "molbio-notebook-table-wrap" });
    void this.scan();
  }

  onClose(): void {
    this.scanGeneration += 1;
    this.scanController?.abort();
    this.scanController = null;
    this.scanning = false;
    this.contentEl.empty();
    super.onClose();
  }

  private cancelScan(): void {
    if (!this.scanning) return;
    this.scanController?.abort();
    setInlineStatus(this.statusEl, "Scan cancelled; no partial scan is available for registration.");
  }

  private async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    const generation = ++this.scanGeneration;
    const controller = new AbortController();
    const statusEl = this.statusEl;
    const tableEl = this.tableEl;
    const refreshBtn = this.refreshBtn;
    const cancelBtn = this.cancelBtn;
    this.scanController = controller;
    const ownsScan = (): boolean => this.scanIsOwner(generation, controller, statusEl);
    // Drive the Rescan button through the shared busy helper so SR users
    // hear aria-busy + the swapped label, and a double-click can't kick off
    // a second scan while the first is still running.
    const revealCancel = window.setTimeout(() => { if (ownsScan()) setButtonShown(cancelBtn, true); }, CANCEL_REVEAL_DELAY_MS);
    try {
      await withBusyButton(refreshBtn, "Scanning…", async () => {
        if (!ownsScan()) return;
        cancelBtn.disabled = false;
        setInlineStatus(statusEl, "Scanning vault files…");
        tableEl.empty();
        try {
          const facts = await this.collectFileFacts(controller.signal, statusEl, ownsScan);
          if (!ownsScan() || controller.signal.aborted) return;
          const existingArtifacts = this.collectExistingArtifacts();
          if (!ownsScan()) return;
          this.items = buildArtifactInbox(facts, { existingArtifacts, includeIgnored: true })
            .filter((item) => item.status !== "ignored" || item.securityBlocked === true);
          if (!ownsScan()) return;
          this.render();
        } catch (err) {
          if (!ownsScan()) return;
          if (isAbortError(err) || controller.signal.aborted) {
            setInlineStatus(statusEl, "Scan cancelled; no partial scan is available for registration.");
            return;
          }
          setInlineStatus(statusEl, formatArtifactScanFailure(undefined, err), { error: true });
        }
      });
    } finally {
      window.clearTimeout(revealCancel);
      if (ownsScan()) {
        this.scanController = null;
        cancelBtn.disabled = true;
        setButtonShown(cancelBtn, false);
        this.scanning = false;
      }
    }
  }

  private scanIsOwner(
    generation: number,
    controller: AbortController,
    statusEl: HTMLElement,
  ): boolean {
    return this.scanning
      && this.scanGeneration === generation
      && this.scanController === controller
      && this.statusEl === statusEl;
  }

  private async collectFileFacts(
    signal: AbortSignal,
    statusEl: HTMLElement,
    ownsScan: () => boolean,
  ): Promise<ArtifactFileFact[]> {
    const files = this.app.vault.getFiles()
      .filter((file) => (
        file.extension.toLowerCase() !== "md"
        && file.extension.toLowerCase() !== "canvas"
        && !isManagedExportPath(file.path)
      ));
    const textLikeExtensions = new Set(["", "env", "txt", "json", "yaml", "yml", "csv", "tsv", "xml", "ini", "cfg", "conf", "pem", "key", "toml", "properties", "sh", "bash", "zsh", "fish", "sql", "py", "js", "mjs", "cjs", "ts", "rb"]);
    const facts = new Array<ArtifactFileFact>(files.length);
    let cursor = 0;
    let completed = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        if (signal.aborted) throw createAbortError();
        const index = cursor++;
        if (index >= files.length) return;
        const file = files[index];
        let content: string | undefined;
        let contentComplete: boolean | undefined;
        let checksum: string | undefined;
        let scanStatus: ArtifactFileFact["scanStatus"] = "indeterminate";
        let scanReason = "complete authoritative scan required before registration";
        let scanEvidence: ArtifactFileFact["scanEvidence"];
        if (file.stat.size <= ARTIFACT_INBOX_SECRET_SCAN_MAX_BYTES) {
          try {
            // Bind the row the user reviews to exact source bytes. Create Record
            // carries this checksum into the authoritative registration service,
            // which rejects a file changed after this discovery snapshot instead
            // of silently approving a different version.
            const readBinary = this.app.vault.readBinary.bind(this.app.vault) as unknown as (
              target: TFile,
              options?: { signal?: AbortSignal },
            ) => Promise<ArrayBuffer | Uint8Array>;
            const bytes = await readVaultBinaryWithTimeout(
              (target, options) => readBinary(target as TFile, options),
              file,
              file.path,
              undefined,
              signal,
            );
            checksum = sha256HexFromBytes(bytes);
            if (textLikeExtensions.has(file.extension.toLowerCase())) {
              content = new TextDecoder("utf-8").decode(bytes);
              contentComplete = true;
            }
            try {
              const registration = scanAuthoritativeArtifactBytes({
                path: file.path,
                bytes,
                revision: `sha256:${checksum}`,
                name: file.name,
                extension: file.extension,
                signal,
              });
              scanStatus = "safe";
              scanReason = "";
              scanEvidence = registration.evidence;
              contentComplete = true;
            } catch (error) {
              if (isAbortError(error) || signal.aborted) throw error;
              if (error instanceof ArtifactScanError) {
                scanStatus = error.state;
                scanReason = formatArtifactScanFailure(file.path, error);
                scanEvidence = error.evidence;
              } else {
                scanStatus = "indeterminate";
                scanReason = formatArtifactScanFailure(file.path, error);
              }
              contentComplete = false;
            }
          } catch (error) {
            if (signal.aborted || isAbortError(error)) throw error;
            content = undefined;
            contentComplete = false;
            scanStatus = "indeterminate";
            scanReason = formatArtifactScanFailure(file.path, error);
          }
        } else {
          contentComplete = false;
          scanStatus = "indeterminate";
          scanReason = file.stat.size > MAX_AUTHORITATIVE_ARTIFACT_BYTES
            ? `file exceeds the ${MAX_AUTHORITATIVE_ARTIFACT_BYTES.toLocaleString()}-byte complete scan budget`
            : "large file requires a complete authoritative byte scan";
        }
        facts[index] = {
          path: file.path,
          name: file.name,
          extension: file.extension,
          sizeBytes: file.stat.size,
          modifiedTime: file.stat.mtime,
          checksum,
          content,
          contentComplete,
          scanStatus,
          scanReason,
          scanEvidence,
        };
        completed += 1;
        if (ownsScan() && (completed % 4 === 0 || completed === files.length)) {
          setInlineStatus(statusEl, `Scanning vault files… ${completed.toLocaleString()} of ${files.length.toLocaleString()}`);
        }
      }
    };
    const concurrency = Math.min(4, Math.max(1, files.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (signal.aborted) throw createAbortError();
    return facts;
  }

  private collectExistingArtifacts(): ResearchArtifact[] {
    const artifacts: ResearchArtifact[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      artifacts.push(...registeredNotebookArtifacts(fm));
    }
    return artifacts;
  }

  private render(): void {
    // the total only; each group row below carries its own count.
    // plain words for "artifact candidates".
    setInlineStatus(this.statusEl, this.items.length === 0
      ? "No unregistered files."
      : `${this.items.length.toLocaleString()} file${this.items.length === 1 ? "" : "s"} found`);
    this.tableEl.empty();
    if (this.items.length === 0) {
      // the status line already says none were found; the empty state says how to add some.
      const empty = this.tableEl.createDiv({ cls: "molbio-artifact-inbox-empty" });
      empty.createEl("p", {
        cls: "molbio-notebook-muted molbio-artifact-inbox-empty-hint",
        // The hint states the one action; it does not promise PDFs and images, which the inbox cannot register.
        text: "Add files to the vault, then click Rescan.",
      });
      return;
    }

    const table = this.tableEl.createEl("table", {
      cls: "molbio-notebook-table molbio-artifact-inbox-table",
      attr: { "aria-label": "Artifact candidates" },
    });
    const colgroup = table.createEl("colgroup");
    // no Status column; the group rows name it (it repeated on every row and overran Kind when narrow).
    for (const cls of [
      "molbio-artifact-inbox-col-kind",
      "molbio-artifact-inbox-col-file",
      "molbio-artifact-inbox-col-details",
      "molbio-artifact-inbox-col-action",
    ]) colgroup.createEl("col", { cls });
    const head = table.createEl("thead").createEl("tr");
    for (const [label, cls] of [
      ["Kind", "molbio-artifact-inbox-kind-cell"],
      ["File", "molbio-artifact-inbox-file-cell"],
      ["Details", "molbio-artifact-inbox-details-cell"],
      ["Action", "molbio-artifact-inbox-actions-cell"],
    ] as const) head.createEl("th", { text: label, cls, attr: { scope: "col" } });
    const body = table.createEl("tbody");
    const visibleItems = this.items.slice(0, MAX_RENDERED_ITEMS);
    const notChecked = (item: ArtifactInboxItem): boolean => item.scanStatus === "indeterminate" || item.status === "large";
    const groups: Array<{ label: string; items: ArtifactInboxItem[] }> = [
      { label: "Ready", items: visibleItems.filter((item) => item.scanStatus === "safe" && item.status === "new") },
      { label: "Blocked", items: visibleItems.filter((item) => item.securityBlocked === true || item.scanStatus === "blocked") },
      // large files and traces whose scan did not finish; a full scan can still register them.
      { label: "Not checked", items: visibleItems.filter((item) => notChecked(item) && !isOpaqueItem(item)) },
      // PDFs, images and Office files: the group row says it once, and the rows carry no actions that cannot work.
      { label: "MolBio can't check inside these files", items: visibleItems.filter((item) => notChecked(item) && isOpaqueItem(item) && item.status !== "registered") },
      { label: "Already registered", items: visibleItems.filter((item) => item.status === "registered" && item.scanStatus !== "blocked") },
    ];
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const groupRow = body.createEl("tr", { cls: "molbio-artifact-inbox-group-row" });
      groupRow.createEl("th", {
        text: `${group.label} (${group.items.length.toLocaleString()})`,
        attr: { scope: "rowgroup", colspan: "4" },
      });
      for (const item of group.items) {
      const row = body.createEl("tr");
      row.createEl("td", {
        text: visibleArtifactKind(item.kind),
        cls: "molbio-artifact-inbox-kind-cell",
        attr: { title: item.kind },
      });
      const fileCell = row.createEl("td", { cls: "molbio-artifact-inbox-file-cell" });
      fileCell.createEl("strong", { text: item.name });
      const pathEl = fileCell.createEl("small", { text: item.path });
      // The path is a redundant secondary line — keep it visible but mute
      // it from the SR's primary announce so the file name leads.
      pathEl.setAttribute("aria-label", `Path: ${item.path}`);
      // No kind-guess confidence ("high") is shown: it tells the reader nothing.
      // The row's one reason sits here, under the size, like the path under the name.
      const details = row.createEl("td", {
        cls: "molbio-artifact-inbox-details-cell",
        text: [
          item.sizeBytes == null ? null : `${item.sizeBytes.toLocaleString()} bytes`,
          item.kind === "pdf" ? doiDetail(item) : null,
        ].filter(Boolean).join(" · "),
      });
      const actions = row.createEl("td", { cls: "molbio-artifact-inbox-actions-cell" });
      const create = actions.createEl("button", {
        text: item.status === "registered" ? "Registered" : "Create record",
        attr: {
          type: "button",
          "aria-label": item.status === "registered"
            ? `Already registered: ${item.name}`
            : `Create research-object record for ${item.name}`,
        },
      });
      const needsFullScan = item.scanStatus === "indeterminate" || item.status === "large";
      // a type the scan cannot read inside (PDF, image, Office) fails a full scan the same way every time,
      // so Scan fully is not offered, and its group row gives the reason.
      const opaque = needsFullScan && isOpaqueItem(item);
      // a file over the scan budget can never be scanned, so it gets a reason, not a disabled button.
      // External references are not supported, so that always-disabled button is gone too.
      const overBudget = needsFullScan && !opaque && !(item.sizeBytes != null && item.sizeBytes <= MAX_AUTHORITATIVE_ARTIFACT_BYTES);
      if (needsFullScan && !opaque && !overBudget) {
        const fullScan = actions.createEl("button", {
          text: "Scan fully",
          attr: { type: "button", "aria-label": `Scan ${item.name} completely before registration` },
        });
        fullScan.addEventListener("click", () => void this.scanFully(item, fullScan));
      }
      if (opaque && item.status !== "registered") {
        setButtonDisabledReason(create, true, "MolBio can't check inside this file type.");
      } else if (item.status !== "new" || needsFullScan) {
        const reason = details.createDiv({ cls: "molbio-disabled-reason", text: rowReason(item, overBudget) });
        setButtonDisabledReason(create, true, reason.textContent ?? "Artifact record cannot be created.", reason);
      }
      create.addEventListener("click", () => void this.createRecord(item, create));
      }
    }
    if (this.items.length > MAX_RENDERED_ITEMS) {
      this.tableEl.createEl("p", {
        cls: "molbio-notebook-muted",
        text: `Showing first ${MAX_RENDERED_ITEMS.toLocaleString()} candidates. Use Notebook search after creating records.`,
      });
    }
  }

  private async scanFully(item: ArtifactInboxItem, btn: HTMLButtonElement): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    const generation = ++this.scanGeneration;
    const controller = new AbortController();
    const statusEl = this.statusEl;
    const cancelBtn = this.cancelBtn;
    this.scanController = controller;
    const ownsScan = (): boolean => this.scanIsOwner(generation, controller, statusEl);
    cancelBtn.disabled = false;
    const revealCancel = window.setTimeout(() => { if (ownsScan()) setButtonShown(cancelBtn, true); }, CANCEL_REVEAL_DELAY_MS);
    try {
      await withBusyButton(btn, "Scanning…", async () => {
        if (!ownsScan()) return;
        try {
          const file = this.app.vault.getAbstractFileByPath(item.path);
          if (!(file instanceof TFile)) throw new Error(`Source file is no longer available: ${item.path}.`);
          const readBinary = this.app.vault.readBinary.bind(this.app.vault) as unknown as (
            target: TFile,
            options?: { signal?: AbortSignal },
          ) => Promise<ArrayBuffer | Uint8Array>;
          const bytes = await readVaultBinaryWithTimeout(
            (target, options) => readBinary(target as TFile, options),
            file,
            item.path,
            undefined,
            controller.signal,
          );
          if (!ownsScan() || controller.signal.aborted) return;
          if (file.stat.size !== bytes.byteLength) {
            throw new Error(`authoritative read was incomplete (expected ${file.stat.size} bytes, received ${bytes.byteLength})`);
          }
          const checksum = sha256HexFromBytes(bytes);
          const registration = scanAuthoritativeArtifactBytes({
            path: item.path,
            bytes,
            revision: `sha256:${checksum}`,
            name: file.name,
            extension: file.extension,
            signal: controller.signal,
          });
          if (!ownsScan()) return;
          item.checksum = checksum;
          item.artifact = { ...item.artifact, ...registration.artifact };
          item.scanEvidence = registration.evidence;
          item.scanStatus = "safe";
          item.scanState = "complete";
          item.scanReason = undefined;
          item.largeFile = false;
          item.status = artifactInboxStatusAfterFullScan(item.status);
          this.render();
        } catch (error) {
          if (!ownsScan() || isAbortError(error) || controller.signal.aborted) return;
          if (error instanceof ArtifactScanError) {
            item.scanStatus = error.state;
            item.scanEvidence = error.evidence;
            item.scanReason = formatArtifactScanFailure(item.path, error);
            item.scanState = error.state === "blocked" ? "blocked" : "not-scanned";
            item.status = error.state === "blocked" ? "ignored" : "large";
            this.render();
          }
          const safeFailure = formatArtifactScanFailure(item.path, error);
          setInlineStatus(statusEl, safeFailure, { error: true });
          notify.error("Scan artifact", new Error(safeFailure));
        }
      });
    } finally {
      window.clearTimeout(revealCancel);
      if (ownsScan()) {
        this.scanController = null;
        cancelBtn.disabled = true;
        setButtonShown(cancelBtn, false);
        this.scanning = false;
      }
    }
  }

  private async createRecord(item: ArtifactInboxItem, btn: HTMLButtonElement): Promise<void> {
    // Drive the per-row Create Record button through the shared busy helper
    // so it disables + surfaces aria-busy + a "Creating…" label while vault
    // I/O is in flight. The finally branch inside withBusyButton restores
    // the original label even when create() rejects.
    await withBusyButton(btn, "Creating…", async () => {
      try {
        const doi = item.kind === "pdf" ? firstDoiCandidate(`${item.name} ${item.path}`) : undefined;
        // Create Record must use the same authoritative binary scan contract as
        // bridge/MCP registration.  Inbox facts are discovery hints only; the
        // service re-reads the exact vault bytes and records checksum + scan
        // evidence in the durable artifact object, including binary files.
        const draft = buildResearchObjectDraftForArtifact(item);
        const record = await buildAuthoritativeArtifactRecord(this.app, {
          artifact: {
            ...item.artifact,
            name: item.name,
            path: item.path,
            filename: item.name,
            kind: item.kind,
          },
          title: draft.title,
          summary: draft.summary,
          source: draft.source,
          tags: (draft.tags ?? []).filter((tag) => tag !== "artifact"),
          sensitivity: draft.sensitivity,
          private: draft.private,
          doi,
          identifiers: doi ? [{ scheme: "doi" as const, value: doi }] : undefined,
        });
        await ensureFolder(this.app, ARTIFACT_RECORD_FOLDER);
        // Instead of silently auto-suffixing on collision, route
        // through the shared confirmCollision helper so users get the same
        // rename / overwrite / cancel arbitration as the importers.
        let path = record.note.suggestedPath;
        const existing = this.app.vault.getAbstractFileByPath(path);
        let collisionAction: "overwrite" | "rename" | "cancel" | null = null;
        let expectedRevision: string | undefined;
        if (existing) {
          // Capture the exact output revision before the confirmation dialog.
          // The writer will compare this token inside vault.process and will
          // refuse a note changed while the dialog was open.
          if (existing instanceof TFile) {
            expectedRevision = await readAuthoritativeArtifactRecordRevision(this.app, path);
          }
          const decision = await confirmCollision(this.app, path);
          collisionAction = decision.action;
          if (decision.action === "cancel") return;
          if (decision.action === "rename" && decision.newPath) path = decision.newPath;
        }
        const written = await writeAuthoritativeArtifactRecord(this.app, record, {
          path,
          overwrite: collisionAction === "overwrite",
          expectedRevision: collisionAction === "overwrite" ? expectedRevision : undefined,
        });
        const file = this.app.vault.getAbstractFileByPath(written.path);
        if (!(file instanceof TFile)) throw new Error(`Artifact record was written but cannot be reopened: ${written.path}.`);
        await this.app.workspace.getLeaf(false).openFile(file);
        notify.createdNote(item.name, path);
        this.close();
      } catch (err) {
        notify.error("Create artifact record", err);
      }
    });
  }
}

const ARTIFACT_INBOX_SECRET_SCAN_MAX_BYTES = 512 * 1024;

function titleCaseStatus(status: string): string {
  if (!status) return "";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/** every kind in sentence case (the column mixed "table" with "Trace"); formats keep their own names. */
const VISIBLE_ARTIFACT_KINDS: Record<string, string> = {
  "sequencing-trace": "Trace",
  genbank: "GenBank",
  fasta: "FASTA",
  pdf: "PDF",
  snapgene: "SnapGene",
};

function visibleArtifactKind(kind: string): string {
  const named = VISIBLE_ARTIFACT_KINDS[kind];
  if (named) return named;
  const words = kind.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * why a row's Create record is unavailable, in one short line without the path the row
 * already shows. Scan fully sits beside "Scan incomplete.", so the line does not name it again.
 */
function rowReason(item: ArtifactInboxItem, overBudget: boolean): string {
  if (item.status === "registered") return "A note already records this file.";
  if (item.securityBlocked === true || item.scanStatus === "blocked") return "May contain a secret. Review it first.";
  if (overBudget) return `Over the ${Math.round(MAX_AUTHORITATIVE_ARTIFACT_BYTES / (1024 * 1024))} MB scan limit.`;
  return "Scan incomplete.";
}

async function ensureFolder(app: App, folder: string): Promise<void> {
  const existing = app.vault.getAbstractFileByPath(folder);
  if (!existing) {
    await app.vault.createFolder(folder);
    return;
  }
  if (!(existing instanceof TFolder)) throw new Error(`${folder} exists but is not a folder`);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function doiDetail(item: ArtifactInboxItem): string | null {
  const doi = firstDoiCandidate(`${item.name} ${item.path}`);
  return doi ? `DOI ${doi}` : null;
}

/**
 * Keep adapter/scanner implementation details out of the modal. The only
 * diagnostic we retain is the already-vault-relative source path, and only
 * after the same path policy used by the registration boundary accepts it.
 */
function formatArtifactScanFailure(path: string | undefined, error: unknown): string {
  const displayPath = safeArtifactDisplayPath(path);
  if (!displayPath) {
    return "Artifact vault scan failed. Retry the scan.";
  }
  // plain words. The path stays: the status line and the notice stand apart from the row.
  if (error instanceof ArtifactScanError && error.state === "blocked") {
    return `Security scan blocked ${displayPath}. Review the file first.`;
  }
  // say the real reason; "retry" never helps a type the scan cannot read inside.
  if (error instanceof ArtifactScanError && isOpaqueScan(error.evidence?.secretScan?.reason)) {
    return "MolBio can't check inside this file type.";
  }
  if (error instanceof ArtifactScanError) {
    return `Scan of ${displayPath} incomplete. Try again.`;
  }
  return `Scan of ${displayPath} failed. Try again.`;
}

/** The scan policy marks types it does not parse inside (PDF, images, Office, archives) as "opaque …".
 * A sequencing trace is parsed; its "opaque" reason means this file failed, so a retry message stays. */
function isOpaqueScan(reason: string | undefined): boolean {
  return typeof reason === "string" && /^opaque (?!sequencing-trace)/.test(reason);
}

function isOpaqueItem(item: ArtifactInboxItem): boolean {
  return isOpaqueScan(item.scanEvidence?.secretScan?.reason);
}

function safeArtifactDisplayPath(path: string | undefined): string | null {
  const raw = typeof path === "string" ? path.trim().replace(/\\/g, "/") : "";
  if (!raw || /[\u0000-\u001F\u007F]/.test(raw) || artifactSourcePathReason(raw)) return null;
  return raw;
}

function createAbortError(): Error {
  const error = new Error("Artifact inbox scan aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}
