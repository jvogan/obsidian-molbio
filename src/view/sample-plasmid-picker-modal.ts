/**
 * sample-plasmid-picker-modal.ts — fuzzy picker for the
 * `molbio:create-plasmid-from-sample` command.
 *
 * Wrap-thin: Obsidian's FuzzySuggestModal handles the search UI, we just
 * supply the items + ENTER handler. ENTER creates a new plasmid note in the
 * vault root (or `Plasmids/`) with a parsed ` ```plasmid` codeblock and
 * opens it.
 *
 * Details:
 *   - Every entry carries a group label prefix ("Cloning vectors / pUC19 — …")
 *     so the picker visually clusters by use-case without needing a custom
 *     section renderer (FuzzySuggestModal does not support section headers
 *     natively; we lean on the prefix instead).
 *   - A tutorial parent is linked only when an existing note matches its
 *     sample.
 *   - Chain entries get a short "lineage note" line in the body so the reader
 *     sees the relationship narrative.
 */
import { App, FuzzySuggestModal, type FuzzyMatch, Modal, TFile } from "obsidian";
import { notify } from "../util/notify";
import {
  buildSamplePlasmidNote,
  getSamplePlasmid,
  renderSamplePlasmidCodeblock,
  SAMPLE_PLASMIDS,
  type SamplePlasmidGroup,
  type SamplePlasmidSpec,
} from "../sample-picker-catalog";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import { findUnusedVaultPath } from "../vault-names";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";
import { logActivity } from "./activity-log";
import { captureAndRestoreFocus, setModalTitleHeading } from "./modal-utils";
import { sampleNoteMatchesId } from "./sample-plasmid-picker-utils";
import { matchesSample, sampleContents } from "./sample-plasmid-reference";
import { findInstalledSamplePlasmid } from "./plasmid-view";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";

// Group sort order in the picker. The "Lineage demo chain" goes last so the
// most useful entries (empty cloning vectors, expression constructs) sit near
// the top of the list. Yeast, mammalian and viral groups sit between
// expression and lineage so users browse host-system by host-system
// (bacterial → yeast → mammalian → viral), with the synthetic lineage demo
// last where it stays out of the picking-a-real-vector flow.
const GROUP_ORDER: ReadonlyArray<SamplePlasmidGroup> = [
  "Cloning vectors",
  "Expression vectors",
  "Yeast vectors",
  "Mammalian vectors",
  "Viral vectors",
  "Lineage demo chain",
];

function groupOf(spec: SamplePlasmidSpec): SamplePlasmidGroup {
  return spec.group ?? "Expression vectors";
}

function groupRank(group: SamplePlasmidGroup): number {
  const idx = GROUP_ORDER.indexOf(group);
  return idx === -1 ? GROUP_ORDER.length : idx;
}

export class SamplePlasmidPickerModal extends FuzzySuggestModal<SamplePlasmidSpec> {
  constructor(app: App) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(this);
    this.setPlaceholder("Search by name or group (such as 'cloning', 'expression', 'yeast')");
    // Vocabulary: "New" for top-level object creation (plasmid note); user-facing
    // copy avoids "create".
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "new plasmid note" },
      { command: "esc", purpose: "cancel" },
    ]);
  }

  getItems(): SamplePlasmidSpec[] {
    // Stable sort: by group rank, then by id within group, preserving the
    // declared ordering inside each group (the source array is already in
    // a sensible order — parents come before children in the lineage
    // chain, which matters for how users read the list).
    return [...SAMPLE_PLASMIDS].sort((a, b) => {
      const rankDelta = groupRank(groupOf(a)) - groupRank(groupOf(b));
      if (rankDelta !== 0) return rankDelta;
      return SAMPLE_PLASMIDS.indexOf(a) - SAMPLE_PLASMIDS.indexOf(b);
    });
  }

  getItemText(item: SamplePlasmidSpec): string {
    // getItemText drives both the fuzzy-match input and the screen-reader
    // announcement, so it returns `id description [group]`: the readout stays
    // short ("pUC19 Minimal cloning backbone bracket Cloning vectors bracket") and
    // fuzzy-match by group name still works. The visible row is built by
    // `renderSuggestion` below. Its section headers are aria-hidden, so the group
    // is announced once through this item text.
    return `${item.id} ${item.description} [${groupOf(item)}]`;
  }

  /**
   * Render each name and description under one group section header. Screen
   * readers consume the concise `getItemText` payload.
   *
   * When the list is long enough to scroll, the per-row group chip alone doesn't
   * tell the user which group they're scrolling inside (the chip scrolls away
   * with its row). On every render we inspect the previous sibling's
   * `data-molbio-group` attribute; when it changes (or the row is the first of
   * its group), we inject a sticky group-header element before the row.
   * `position: sticky; top: 0` is applied inline. FuzzySuggestModal does not
   * natively support section headers, so this DOM-level synthesis is the
   * simplest route.
   */
  renderSuggestion(match: FuzzyMatch<SamplePlasmidSpec>, el: HTMLElement): void {
    const item = match.item;
    el.empty();
    el.addClass("molbio-sample-picker-row");
    const groupName = groupOf(item);
    el.setAttribute("data-molbio-group", groupName);
    // Tutorial rows retain their distinct class and section label.
    const isDemo = groupName === "Lineage demo chain";
    if (isDemo) el.addClass("molbio-sample-picker-demo-group");
    // The section header supplies the group once; each row starts with its name.
    el.createSpan({
      cls: "molbio-sample-picker-id",
      text: item.id,
    });
    el.createSpan({
      cls: "molbio-sample-picker-desc",
      text: item.description,
    });

    // Inject a sticky group-section header before the first row of each group.
    // FuzzySuggestModal calls renderSuggestion synchronously per item, so the
    // previous row has already been appended when we look at
    // `el.previousElementSibling`.
    const parent = el.parentElement;
    if (parent) {
      const prev = el.previousElementSibling;
      const prevGroup =
        prev instanceof HTMLElement
          ? prev.getAttribute("data-molbio-group")
          : null;
      const prevIsHeader =
        prev instanceof HTMLElement &&
        prev.classList.contains("molbio-sample-picker-section-header");
      if (!prev || (prevGroup !== groupName && !prevIsHeader)) {
        const header = parent.createDiv({
          cls: "molbio-sample-picker-section-header",
          text: isDemo ? `${groupName} · Tutorial` : groupName,
        });
        header.setAttribute("data-molbio-group-header", groupName);
        header.setAttribute("aria-hidden", "true");
        // Move the header to sit immediately before this row. createDiv
        // appended it as the last child of `parent` — insertBefore moves
        // it into the correct slot (the row was the last child until the
        // header was appended).
        parent.insertBefore(header, el);
      }
    }
  }

  async onChooseItem(item: SamplePlasmidSpec): Promise<void> {
    try {
      const existing = await this.findMatchingSample(item);
      if (existing) {
        const decision = await this.promptSampleAlreadyExists(item.id);
        if (decision === "cancel") {
          this.close();
          return;
        }
        if (decision === "open" && await matchesSample(this.app, existing, this.expectedSampleContents(item))) {
          await this.app.workspace.getLeaf(false).openFile(existing);
          this.close();
          notify.ok(`Opened existing ${item.id}.`);
          return;
        }
        if (decision === "open") {
          notify.warn("The sample note changed. Pick the sample again to add a fresh copy.");
          return;
        }
      }

      const parentPaths: Record<string, string> = {};
      for (const name of item.parents ?? []) {
        const reference = getSamplePlasmid(name);
        const parent = reference && await this.findMatchingSample(reference, { unique: true });
        if (parent) parentPaths[name] = parent.path;
      }
      const targetPath = await this.resolveTargetPath(item.id);
      const noteBody = buildSamplePlasmidNote(item, { parentPaths });
      // Record the creation through the canonical `logActivity()` helper after
      // vault.create so the Provenance timeline and the Connections Center
      // Provenance lens see a "created from sample" event for the chain child.
      const file = await this.app.vault.create(targetPath, noteBody);
      if (file instanceof TFile) {
        await openCreatedPlasmidNote(this.app, file);
        // Close the picker immediately after opening the new note so the modal
        // doesn't linger over the freshly-opened plasmid view. Idempotent —
        // Obsidian's FuzzySuggestModal also auto-closes on selection, but failures
        // earlier in the flow (path collision, vault.create) leave the modal open, and
        // we want a single explicit close-on-success path.
        this.close();
        // Route through the canonical activity-log sidecar so the Provenance lens
        // surfaces the event.
        try {
          await logActivity(
            this.app,
            file,
            "create-plasmid",
            Object.keys(parentPaths).length > 0
              ? `Created ${item.id} from sample library as derivative of ${Object.keys(parentPaths).join(", ")}`
              : `Created ${item.id} from sample library`,
            "sample-picker",
          );
        } catch (logErr) {
          console.warn("[molbio] sample-picker logActivity failed:", logErr);
        }
      }
      // Past-tense narration of a top-level-object creation canonicalizes to "New"
      // (e.g. "New sample plasmid").
      notify.ok(`New sample plasmid ${item.id} at ${targetPath}.`);
    } catch (err) {
      notify.error("Failed to add sample plasmid", err);
    }
  }

  /** Pick a path that doesn't collide with an existing note. */
  private async resolveTargetPath(id: string): Promise<string> {
    const baseFolder = this.app.vault.getAbstractFileByPath("Plasmids") ? "Plasmids" : "";
    const installed = id === "pUC19" ? await findInstalledSamplePlasmid(this.app, id, true) : null;
    const stem = installed?.path.replace(/\.md$/i, "") ?? (baseFolder ? `${baseFolder}/${id}` : id);
    const desired = `${stem}.md`;
    try {
      return findUnusedVaultPath(this.app, desired);
    } catch {
      // Pathological case — 10,000 collisions. Fall back to a timestamp
      // suffix so the user is never blocked from creating a sample note.
      return `${stem}-${Date.now()}.md`;
    }
  }

  private expectedSampleContents(item: SamplePlasmidSpec): string {
    const parsed = parsePlasmidBlock(extractPlasmidBlockBody(renderSamplePlasmidCodeblock(item)));
    if (!parsed.ok) throw new Error(`Could not read the ${item.id} sample.`);
    return sampleContents(parsed.plasmid);
  }

  private async findMatchingSample(item: SamplePlasmidSpec, { unique = false } = {}): Promise<TFile | null> {
    const expected = this.expectedSampleContents(item);
    const installed = item.id === "pUC19" || item.id === "pBR322" ? await findInstalledSamplePlasmid(this.app, item.id) : null;
    const files = this.app.vault.getMarkdownFiles();
    const exportRoots = vaultExportRoots(this.app, files);
    const candidates = new Set([...(installed ? [installed] : []), ...files]);
    let match: TFile | null = null;
    for (const file of candidates) {
      if (!isDefaultScopePath(file.path, { exportRoots, excludeShareExports: true })) continue;
      const name = file.basename.replace(/^\d+ - /, "").replace(/-\d+$/, "");
      const marker = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (file !== installed && name !== item.id && !sampleNoteMatchesId(marker, item.id)) continue;
      if (!await matchesSample(this.app, file, expected)) continue;
      if (!unique) return file;
      if (match) return null;
      match = file;
    }
    return match;
  }

  /**
   * 3-option prompt when the user picks a sample that already exists in the
   * vault. Default focus on "Open existing" so the happy path (hit Enter, see
   * the note you already created) doesn't accidentally seed a copy.
   */
  private promptSampleAlreadyExists(
    sampleId: string,
  ): Promise<"open" | "reseed" | "cancel"> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: "open" | "reseed" | "cancel"): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const modal = new Modal(this.app);
      modal.containerEl?.classList?.add("molbio-dialog-layer");
      captureAndRestoreFocus(modal);
      setModalTitleHeading(modal.titleEl, `${sampleId} already exists`);

      modal.onOpen = () => {
        const { contentEl } = modal;
        contentEl.empty();
        contentEl.addClass("molbio-confirm-modal");
        contentEl.addClass("molbio-sample-exists-modal");

        contentEl.createEl("p", {
          cls: "molbio-confirm-message",
          // "Add" rather than "create": this is a fresh copy (appending a second
          // variant note to the vault). Keep "Open" for navigating to the existing one.
          text: `${sampleId} already exists in your vault. Open the existing one, or add a fresh copy?`,
        });

        const buttons = contentEl.createDiv({ cls: "molbio-confirm-buttons" });

        const openBtn = buttons.createEl("button", {
          text: `Open existing ${sampleId}`,
          cls: "molbio-action-btn mod-cta",
        });
        openBtn.addEventListener("click", () => {
          settle("open");
          modal.close();
        });

        const reseedBtn = buttons.createEl("button", {
          text: "Add a fresh copy",
          cls: "molbio-action-btn",
        });
        reseedBtn.addEventListener("click", () => {
          settle("reseed");
          modal.close();
        });

        const cancelBtn = buttons.createEl("button", {
          text: "Cancel",
          cls: "molbio-action-btn",
        });
        cancelBtn.addEventListener("click", () => {
          settle("cancel");
          modal.close();
        });

        modal.scope.register([], "Escape", () => {
          settle("cancel");
          modal.close();
        });

        // Default focus on the safe-and-common path: open the existing
        // sample. RAF defers focus until the modal is in the DOM.
        requestAnimationFrame(() => {
          openBtn.focus();
        });
      };

      modal.onClose = () => {
        modal.contentEl.empty();
        // Close-X or any unhandled dismissal resolves as cancel. settle is
        // idempotent so a previous click-handler resolve still wins.
        settle("cancel");
      };

      modal.open();
    });
  }
}
