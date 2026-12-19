/**
 * Team memory (GBrain): preview and write the redacted GBrain projection
 * from inside Obsidian.
 *
 * The modal reads the vault in-process, runs the same projection as the
 * `molbio-gbrain` CLI, shows every page it would share and every note it
 * holds back, and writes the pages to a folder outside the vault with the
 * shared writer. It never runs `gbrain` or `gbrain sync` and makes no
 * network request; the "Connect to GBrain" section only prints the commands.
 */
import { App, Platform, Setting, TFile, setIcon, setTooltip, type ToggleComponent } from "obsidian";
import {
  applyTeamMemoryMissingIds,
  planTeamMemoryMissingIds,
  TEAM_MEMORY_FILTERS,
  TEAM_MEMORY_OUTPUT_EXAMPLE,
  TEAM_MEMORY_PROFILES,
  TEAM_MEMORY_PROFILE_COPY,
  TEAM_MEMORY_RUNNABLE_HINT,
  TEAM_MEMORY_WINDOWS_HINT,
  collectTeamMemoryRecords,
  describeTeamMemoryOutputState,
  describeTeamMemoryPrivacy,
  filterTeamMemoryRows,
  formatTeamMemoryLastProjection,
  projectTeamMemoryAsync,
  readTeamMemoryLastProjection,
  teamMemoryShellQuote,
  teamMemoryDisplayPath,
  teamMemorySchemaPackCommand,
  teamMemorySetupSteps,
  teamMemorySourceFromApp,
  teamMemorySummaryCards,
  teamMemoryCollectionSnapshot,
  teamMemoryVaultBasePath,
  validateTeamMemoryAbsolutePath,
  validateTeamMemoryOutputFolder,
  writeTeamMemoryProjection,
  type TeamMemoryCollection,
  type TeamMemoryShareScope,
  type TeamMemoryIdAssignment,
  type TeamMemoryFilter,
  type TeamMemoryOutputCheck,
  type TeamMemoryPathCheck,
  type TeamMemoryPreview,
  type TeamMemoryPrivacyLine,
  type TeamMemoryProfile,
  type TeamMemoryRow,
  type TeamMemorySettings,
  type TeamMemoryWriteResult,
} from "../team-memory-projection";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { setButtonDisabledReason, setInlineStatus } from "./ui-utils";
import {
  GBRAIN_PROJECTION_JOURNAL, GBRAIN_PROJECTION_MANIFEST, confinedOutputPath, inspectProjection,
  isProjectionRecoveryArtifactName, planProjectionWrite, readProjectionManifest, recoverProjection, revokeProjection,
} from "../../addons/gbrain/src/projection-writer.mjs";
import { teamMemoryCliPagesMatch } from "../team-memory-cli-parity";
import { isTeamInventoryProtectedWrite, TEAM_INVENTORY_MARKER, teamInventoryAccessMode } from "../team-inventory-access";
import { isTeamMemoryExportCopy, leaveTeamMemoryNoteOut, restoreTeamMemoryNote, teamMemoryPreviewChanged, teamMemoryShareSource, TeamMemoryShareRefusal, type TeamMemoryLeftOut } from "../team-memory-dont-share";
import { indexTeamMemoryPages, searchTeamMemoryPages } from "../team-memory-page-search";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import {
  compareTeamMemoryWriteFolder,
  describeTeamMemoryChanges,
  isTeamMemoryOutputDirectory,
  teamMemoryPlainWriteError,
  teamMemoryRemovalWarning,
  type TeamMemoryNoteParts,
  type TeamMemoryPageChange,
  type TeamMemoryWriteChanges,
  type TeamMemoryWriteComparison,
} from "../team-memory-write-changes";
import { createHash } from "crypto";
import { existsSync, lstatSync, statSync, readdirSync, readFileSync } from "fs";
import { isAbsolute, join } from "path";

/** Who reads the pages. The pages are the same; "markdown" hides the GBrain steps and wording. */
export type TeamMemoryDestination = "gbrain" | "markdown";

/** The plugin surface the modal needs: its live settings and a save. */
export interface TeamMemoryHost {
  readonly manifest?: { version: string };
  settings: TeamMemorySettings & { teamMemoryDestination?: TeamMemoryDestination };
  saveSettings(): Promise<void>;
}

/** One group of the privacy card: what the profile shares, withholds or excludes, a line per fact. */
export interface TeamMemoryPrivacyGroup { label: "Shares" | "Withheld" | "Excluded"; kind: "shared" | "withheld"; lines: string[] }

/**
 * The profile's privacy lines as three groups, so the card says "withheld" and "excluded" once each.
 * Derived from describeTeamMemoryPrivacy, never hardcoded, because Knowledge and the export and sequence switches
 * change the lines. Every label and qualifier stays: plain withheld fields join into one line; a field with a
 * qualifier, or a line of another shape, keeps its own.
 */
export function groupTeamMemoryPrivacy(lines: readonly TeamMemoryPrivacyLine[]): TeamMemoryPrivacyGroup[] {
  const shares: string[] = [];
  const withheld: string[] = [];
  const withheldLines: string[] = [];
  const excluded: string[] = [];
  for (const { label, value, kind } of lines) {
    const keyword = value.match(/^(included|shared|withheld|excluded)\b[,;]?\s*(.*)$/);
    const rest = keyword?.[2] ?? "";
    if (kind === "shared") shares.push(!keyword ? `${label}: ${value}` : rest ? `${label}, ${rest}` : label);
    else if (keyword?.[1] === "excluded") excluded.push(rest ? `${label}, ${rest}` : label);
    else if (keyword?.[1] === "withheld") withheld.push(rest ? `${label} (${rest})` : label);
    else withheldLines.push(`${label}: ${value}`);
  }
  const joined = (names: string[]) => names.map((name, i) => i === 0 ? name : name.charAt(0).toLowerCase() + name.slice(1)).join(", ");
  const groups: TeamMemoryPrivacyGroup[] = [
    { label: "Shares", kind: "shared", lines: shares },
    { label: "Withheld", kind: "withheld", lines: [...(withheld.length ? [joined(withheld)] : []), ...withheldLines] },
    { label: "Excluded", kind: "withheld", lines: excluded },
  ];
  return groups.filter((group) => group.lines.length > 0);
}

/** The destination's words where the dialog would otherwise name GBrain. No other tool is named. */
const DESTINATION_COPY: Record<TeamMemoryDestination, { desc: string; bodies: string; network: string }> = {
  gbrain: {
    desc: "A local knowledge base your team and its AI can search.",
    // GBrain's guarded setup keeps embeddings and models off (addons/gbrain README), but other setups send text on.
    bodies: "GBrain receives the note text after sync. Some GBrain setups also send it to model providers.",
    network: "None. MolBio never connects to GBrain.",
  },
  markdown: {
    desc: "Any tool that reads a folder of Markdown can use the pages.",
    bodies: "Any tool or AI model that reads the folder can read the note text.",
    network: "None. MolBio only writes the folder.",
  },
};

interface WriteParts { head: string; path: string; tail: string }
type PageFilter = TeamMemoryFilter | "changed";
type PageSort = "title" | "type";

function changedPages(changes: TeamMemoryWriteChanges | null): ReadonlyMap<string, TeamMemoryPageChange> | null {
  return changes && "changedPages" in changes ? changes.changedPages : null;
}

/** Rows rendered at once; the filter and search narrow the rest. */
const TABLE_ROW_LIMIT = 300;
/** The output folder field's description: its state line and, when it differs, the resolved folder. */
const OUTPUT_STATUS_ID = "molbio-team-memory-output-status";
const OUTPUT_PATH_ID = "molbio-team-memory-output-path";

/** Electron's shell, when this Obsidian exposes it. */
function electronShell(): { openPath?: (path: string) => Promise<string> } | null {
  try {
    const load = (window as unknown as { require?: (id: string) => unknown }).require;
    const electron = typeof load === "function" ? load("electron") as { shell?: { openPath?: (path: string) => Promise<string> } } | undefined : undefined;
    return electron?.shell ?? null;
  } catch {
    return null;
  }
}

/**
 * ": 1 new · 1 updated · 28 unchanged" as clauses that join back to it. A clause's rank is how long it stays: "unchanged"
 * goes first, then "updated" and "new", and "removed", the clause about pages that get deleted, goes last.
 */
function teamMemoryChangeClauses(cut: string): { sep: string; label: string; rank: number }[] {
  return cut.replace(/^: /, "").split(" · ").map((label, i) => ({
    sep: i ? " · " : ": ", label, rank: /unchanged$/.test(label) ? 1 : /updated$/.test(label) ? 2 : /new$/.test(label) ? 3 : 4,
  }));
}

/** The write result in three parts: what was written, where, and when. A narrow footer cuts only the folder. */
function teamMemoryWriteParts(result: TeamMemoryWriteResult, at: string, profile: TeamMemoryProfile): WriteParts {
  const pages = (n: number) => `${n.toLocaleString()} ${n === 1 ? "page" : "pages"}`;
  const when = new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const removed = result.removed > 0 ? ` Removed ${pages(result.removed)}.` : "";
  const kind = TEAM_MEMORY_PROFILE_COPY[profile].label.toLowerCase();
  return { head: `Wrote ${pages(result.written)} (${kind}) to `, path: result.output, tail: `, ${when}.${removed}` };
}

function isPublicationJournal(name: string): boolean {
  return name.startsWith(GBRAIN_PROJECTION_JOURNAL) && isProjectionRecoveryArtifactName(name) === true;
}

function reviewPublication(output: string) {
  const status = inspectProjection(output);
  try {
    const folder = lstatSync(output);
    if (folder.isDirectory()) {
      // A staged journal can precede the first manifest or sit beside a stale marker.
      const interrupted = readdirSync(output).some(isPublicationJournal);
      return { status, interrupted, folderId: `${folder.dev}:${folder.ino}` };
    }
  } catch { /* The status already explains an unavailable folder. */ }
  return { status, interrupted: false, folderId: null };
}

export class TeamMemoryModal extends MolBioModal {
  private readonly host: TeamMemoryHost;
  private readonly onDispose?: () => void;
  private profile: TeamMemoryProfile;
  private destination: TeamMemoryDestination;
  private readonly destinationButtons = new Map<TeamMemoryDestination, HTMLButtonElement>();
  /** Both destinations' lines share one cell, so the row keeps its height whichever shows. */
  private readonly destinationDescEls = new Map<TeamMemoryDestination, HTMLElement>();
  private readonly profileDescEls = new Map<TeamMemoryProfile, HTMLElement>();
  /** Blank room at the end of Options that keeps a clicked choice still when the page gets shorter. */
  private scrollKeepEl: HTMLElement | null = null;
  private includeExports: boolean;
  private includeInventoryHistory = false;
  private includeSequences: boolean;
  private knowledgeConfirmed = false;
  private filter: PageFilter = "all";
  private sort: PageSort | null = null;
  private query = "";
  private projectionScope: "all" | "selected" | "share" = "all";
  private readonly shareScope?: TeamMemoryShareScope;
  private idAssignments: readonly TeamMemoryIdAssignment[] = [];
  private idsEl: HTMLElement | null = null;
  private idsOpen = false;
  /** The last read or preview failed; the footer then points at the error instead of only saying refresh. */
  private loadFailed = false;
  private assignButton: HTMLButtonElement | null = null;
  private allPreview: TeamMemoryPreview | null = null;
  private scopeCountEl: HTMLElement | null = null;
  private removalConfirmation: { key: string; count: number } | null = null;
  private selectedPath: string | null = null;
  /** The page pane shows the exact Markdown instead of the set page; kept across rows. */
  private previewSource = false;
  /** Folded by default, so the page's own text leads instead of an open properties block; kept across pages. */
  private propsOpen = false;
  /** Notes marked private from the list, by path; Undo is drawn in the row's own slot and in a notice. */
  private readonly leftOut = new Map<string, { record: TeamMemoryLeftOut; hideNotice: () => void }>();
  private readonly retainedLeftOut = new Set<string>();
  /** The changed row is a fallback scroll anchor for the next list render. */
  private shareChangePath: string | null = null;
  /** The row whose share control takes focus when the list is drawn again. */
  private shareFocusPath: string | null = null;
  /** The page in view (another row's) keeps this scroll when the vault is read again. */
  private keepPageScroll: { path: string; top: number } | null = null;
  private pageIndex = new Map<string, TeamMemoryRow>();
  private pageIndexFor: TeamMemoryPreview | null = null;
  private outputInputEl: HTMLInputElement | null = null;
  private collection: TeamMemoryCollection | null = null;
  private preview: TeamMemoryPreview | null = null;
  private busy: "reading" | "projecting" | "writing" | null = null;
  private previewAbort: AbortController | null = null;
  private writeCheckAbort: AbortController | null = null;
  private saveTimer: number | null = null;
  private tableTimer: number | null = null;
  private tableRenderToken = 0;

  private profileInputs = new Map<TeamMemoryProfile, HTMLInputElement>();
  private privacyEl: HTMLElement | null = null;
  private cardsEl: HTMLElement | null = null;
  private filterSelect: HTMLSelectElement | null = null;
  private changedOption: HTMLOptionElement | null = null;
  private countEl: HTMLElement | null = null;
  private loadStatusEl: HTMLElement | null = null;
  /** The view switch and progress, in the title band, outside contentEl; removed on close. */
  private headEl: HTMLElement | null = null;
  private tableBody: HTMLElement | null = null;
  private previewEl: HTMLElement | null = null;
  private splitEl: HTMLElement | null = null;
  private controlsEl: HTMLElement | null = null;
  private consentEl: HTMLElement | null = null;
  /** Pages' Profile menu; a narrow band puts Knowledge's permission beside it. */
  private profilePickEl: HTMLElement | null = null;
  private consentObserver: ResizeObserver | null = null;
  private reasonObserver: ResizeObserver | null = null;
  private consentWidth = 0;
  private profilesEl: HTMLElement | null = null;
  private profileSelect: HTMLSelectElement | null = null;
  private readonly viewButtons = new Map<"pages" | "options", HTMLButtonElement>();
  private outputStatusEl: HTMLElement | null = null;
  private outputPathEl: HTMLElement | null = null;
  private confirmSetting: Setting | null = null;
  private sequencesSetting: Setting | null = null;
  private confirmToggle: ToggleComponent | null = null;
  private output: TeamMemoryOutputCheck | null = null;
  private resultEl: HTMLElement | null = null;
  private lastEl: HTMLElement | null = null;
  private stepsEl: HTMLElement | null = null;
  /** The add-on CLI command that writes the same pages for either destination. */
  private cliEl: HTMLElement | null = null;
  private otherToolsEl: HTMLDetailsElement | null = null;
  private stopSharingEl: HTMLDetailsElement | null = null;
  private outputRevoked = false;
  private publishedExample?: { profile?: string; title: string };
  private cliRender = 0;
  private cliParity: { preview: TeamMemoryPreview; vault: string; abort: AbortController; match: Promise<boolean> } | null = null;
  private cliGeneration: { preview: TeamMemoryPreview; output: TeamMemoryOutputCheck; value: string | null | undefined } | null = null;
  private readonly setupPathChecks = new Map<"addon" | "connection", TeamMemoryPathCheck>();
  /** Connect's checklist; each item's marker flips in place, so the path fields keep focus. */
  private readonly readyItems = new Map<"pages" | "addon" | "connection", HTMLElement>();
  private readyPagesEl: HTMLElement | null = null;
  private connectEl: HTMLDetailsElement | null = null;
  /** In the footer once the folder holds MolBio pages; it opens Connect to GBrain in Options. */
  private connectLink: HTMLButtonElement | null = null;
  /** After Connect to GBrain, shown on the same condition; it opens the output folder. */
  private openLink: HTMLButtonElement | null = null;
  /** What Write pages would change, for the footer's idle line. Computed on preview, folder and write. */
  private changes: TeamMemoryWriteChanges | null = null;
  private refreshButton: HTMLButtonElement | null = null;
  private writeButton: HTMLButtonElement | null = null;
  private writeReasonEl: HTMLElement | null = null;
  /** The result line's text, repeated in the footer slot so write progress and the result stay in view. */
  private resultNote: { text: string; error: boolean; parts?: WriteParts; removal?: TeamMemoryNoteParts; transient?: boolean; publication?: boolean } | null = null;
  /** Assign IDs drops the preview; nothing runs until Refresh preview. */
  private previewDropped = false;

  constructor(app: App, host: TeamMemoryHost, onDispose?: () => void, shareScope?: TeamMemoryShareScope) {
    super(app, { title: "Team memory", size: "canvas" });
    this.host = host;
    this.onDispose = onDispose;
    // Own a detached immutable copy, including nested review rows.
    if (shareScope) {
      const rows = <T extends object>(values: readonly T[]) => Object.freeze(values.map(value => Object.freeze({ ...value })));
      this.shareScope = Object.freeze({ ...shareScope,
        included: rows(shareScope.included), exclusions: Object.freeze([...shareScope.exclusions]),
        withheldOccurrences: rows(shareScope.withheldOccurrences), privacyDecisions: rows(shareScope.privacyDecisions),
        omissions: rows(shareScope.omissions),
      });
      this.projectionScope = "share";
    }
    this.profile = host.settings.gbrainProfile === "knowledge" ? "knowledge" : "coordination";
    this.destination = host.settings.teamMemoryDestination === "markdown" ? "markdown" : "gbrain";
    this.includeExports = host.settings.gbrainIncludeExports === true;
    this.includeSequences = host.settings.gbrainIncludeSequences === true;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    this.headEl?.remove();
    this.headEl = null;
    contentEl.addClass("molbio-team-memory");
    contentEl.dataset.view = "pages";
    contentEl.dataset.destination = this.destination;
    this.knowledgeConfirmed = false;
    this.selectedPath = null;
    // A read from a closed session is discarded; a write keeps running.
    if (this.busy === "reading") this.busy = null;

    if (Platform.isMobile || !teamMemoryVaultBasePath(this.app)) {
      contentEl.createEl("p", {
        cls: "molbio-team-memory-mobile",
        text: "Team memory needs Obsidian on a computer, because it writes pages to a folder outside the vault.",
      });
      const footer = contentEl.createDiv({ cls: "modal-button-container" });
      footer.createEl("button", { text: "Close", attr: { type: "button" } })
        .addEventListener("click", () => this.close());
      return;
    }

    // Two views. Pages: the counts, the profile and folder row, then the list beside its page, in a
    // body that never scrolls. Options keeps the switches, privacy and folder actions in one scroll.
    this.renderPagesSection(contentEl);
    this.renderProfileSection(contentEl);
    this.renderWriteSection(contentEl);
    this.renderConnectSection(contentEl);
    this.cliEl = contentEl.createDiv({ cls: "molbio-team-memory-cli molbio-team-memory-hidden" });
    this.renderOtherTools(contentEl);
    this.renderStopSharing(contentEl);
    this.scrollKeepEl = contentEl.createDiv({ cls: "molbio-team-memory-scroll-keep", attr: { "aria-hidden": "true" } });
    this.scrollKeepEl.hidden = true;
    this.renderFooter(contentEl);
    this.setView("pages");
    this.renderDestination();

    this.renderSummary();
    this.updateOutputStatus();
    if (this.connectEl) this.connectEl.open = this.folderHasPages();
    this.renderSetupSteps();
    void this.loadPreview();
  }

  onClose(): void {
    this.retainedLeftOut.clear();
    this.shareChangePath = null;
    this.shareFocusPath = null;
    this.keepPageScroll = null;
    this.tableRenderToken++;
    if (this.tableTimer !== null) window.clearTimeout(this.tableTimer);
    this.tableTimer = null;
    this.previewAbort?.abort();
    this.previewAbort = null;
    this.writeCheckAbort?.abort();
    this.writeCheckAbort = null;
    this.idsEl = null;
    this.assignButton = null;
    this.idAssignments = [];
    this.collection = null;
    this.allPreview = null;
    this.scopeCountEl = null;
    this.removalConfirmation = null;
    this.preview = null;
    this.pageIndex.clear();
    this.pageIndexFor = null;
    this.outputInputEl = null;
    this.profileInputs.clear();
    this.destinationButtons.clear();
    this.destinationDescEls.clear();
    this.scrollKeepEl = null;
    this.profileDescEls.clear();
    this.privacyEl = null;
    this.cardsEl = null;
    this.filterSelect = null;
    this.changedOption = null;
    this.countEl = null;
    this.loadStatusEl = null;
    this.headEl?.remove();
    this.headEl = null;
    this.tableBody = null;
    this.previewEl = null;
    this.splitEl = null;
    this.controlsEl = null;
    this.consentObserver?.disconnect();
    this.consentObserver = null;
    this.reasonObserver?.disconnect();
    this.reasonObserver = null;
    this.consentEl = null;
    this.profilePickEl = null;
    this.profilesEl = null;
    this.profileSelect = null;
    this.viewButtons.clear();
    this.outputStatusEl = null;
    this.outputPathEl = null;
    this.confirmSetting = null;
    this.sequencesSetting = null;
    this.confirmToggle = null;
    this.output = null;
    this.resultEl = null;
    this.lastEl = null;
    this.stepsEl = null;
    this.cliEl = null;
    this.otherToolsEl = null;
    this.stopSharingEl = null;
    this.outputRevoked = false;
    this.cliRender++;
    this.clearCliParity();
    this.cliGeneration = null;
    this.setupPathChecks.clear();
    this.readyItems.clear();
    this.readyPagesEl = null;
    this.connectEl = null;
    this.connectLink = null;
    this.openLink = null;
    this.changes = null;
    this.refreshButton = null;
    this.writeButton = null;
    this.writeReasonEl = null;
    this.resultNote = null;
    if (this.busy !== "writing") this.busy = null;
    this.flushSettingsSave();
    super.onClose();
    this.contentEl.empty();
    this.onDispose?.();
  }

  // ── Profile and privacy ─────────────────────────────────────────────────

  private renderProfileSection(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-team-memory-section molbio-team-memory-options" });
    this.renderDestinationRow(section);
    const fieldset = this.profilesEl = section.createEl("fieldset", { cls: "molbio-team-memory-profiles" });
    fieldset.createEl("legend", { cls: "molbio-team-memory-section-title", text: "Profile" });
    const name = `molbio-team-memory-profile-${Math.random().toString(36).slice(2, 8)}`;
    for (const profile of TEAM_MEMORY_PROFILES) {
      const copy = TEAM_MEMORY_PROFILE_COPY[profile];
      const option = fieldset.createEl("label", { cls: "molbio-team-memory-profile" });
      const input = option.createEl("input", { attr: { type: "radio", name, value: profile } });
      input.checked = profile === this.profile;
      const text = option.createDiv({ cls: "molbio-team-memory-profile-text" });
      text.createDiv({ cls: "molbio-team-memory-profile-name", text: copy.label });
      this.profileDescEls.set(profile, text.createDiv({ cls: "molbio-team-memory-profile-desc", text: this.profileDescription(profile) }));
      input.addEventListener("change", () => {
        if (input.checked) this.keepStill(option, () => this.setProfile(profile));
      });
      this.profileInputs.set(profile, input);
    }

    // The permission Knowledge needs: in Pages it sits at the end of the title band, in Options under
    // the profile cards. It starts off and resets on every profile change.
    this.confirmSetting = new Setting(this.consentEl ?? section)
      .setName("Allow note bodies")
      .setDesc(DESTINATION_COPY[this.destination].bodies)
      .addToggle((toggle) => {
        this.confirmToggle = toggle;
        toggle.setValue(false).onChange((value) => {
          this.knowledgeConfirmed = value;
          this.updateWriteButton();
        });
      });
    this.confirmSetting.settingEl.addClass("molbio-team-memory-confirm");

    // Shown only with Knowledge, the one profile it changes. Its stored value is untouched.
    this.sequencesSetting = new Setting(section)
      .setName("Include sequences in knowledge profile")
      .setDesc("From note bodies and properties.")
      .addToggle((toggle) => toggle.setValue(this.includeSequences).onChange((value) => {
        if (this.busy === "writing") { toggle.setValue(this.includeSequences); return; }
        this.includeSequences = value;
        this.host.settings.gbrainIncludeSequences = value;
        this.scheduleSettingsSave(0);
        void this.reproject();
      }));

    new Setting(section)
      .setName("Include export copies")
      .setDesc("Notes in MolBio's export folder and in export packages. Turn on only after you review them.")
      .addToggle((toggle) => toggle.setValue(this.includeExports).onChange((value) => {
        if (this.busy === "writing") {
          if (value !== this.includeExports) toggle.setValue(this.includeExports);
          return;
        }
        this.includeExports = value;
        this.host.settings.gbrainIncludeExports = value;
        this.scheduleSettingsSave(0);
        void this.reproject();
      }));

    new Setting(section)
      .setName("Include inventory history")
      .setDesc("Journals and transactions. Off shares current stock only.")
      .addToggle((toggle) => toggle.setValue(this.includeInventoryHistory).onChange((value) => {
        if (this.busy === "writing") {
          if (value !== this.includeInventoryHistory) toggle.setValue(this.includeInventoryHistory);
          return;
        }
        this.includeInventoryHistory = value;
        void this.reproject();
      }));

    const privacy = section.createDiv({ cls: "molbio-team-memory-privacy-block" });
    privacy.createEl("h3", { cls: "molbio-team-memory-section-title", text: "What this profile shares" });
    this.privacyEl = privacy.createEl("dl", { cls: "molbio-team-memory-privacy" });
  }

  /** A profile's card text, naming the destination's readers instead of GBrain when the pages go to a plain folder. */
  private profileDescription(profile: TeamMemoryProfile): string {
    const text = TEAM_MEMORY_PROFILE_COPY[profile].description;
    return this.destination === "markdown" ? text.replace("GBrain and its model providers", "any tool that reads the folder") : text;
  }

  /**
   * GBrain or a plain Markdown folder. The pages are the same either way; the choice only decides
   * which destination help and wording show. It leads Options so its control stays above the changing content.
   */
  private renderDestinationRow(section: HTMLElement): void {
    const setting = new Setting(section).setName("Destination");
    setting.settingEl.addClass("molbio-team-memory-destination");
    for (const id of ["gbrain", "markdown"] as const) this.destinationDescEls.set(id, setting.descEl.createSpan({ text: DESTINATION_COPY[id].desc }));
    const group = setting.controlEl.createDiv({ cls: "molbio-modal-segmented", attr: { role: "group", "aria-label": "Destination" } });
    for (const [id, label] of [["gbrain", "GBrain"], ["markdown", "Markdown folder"]] as const) {
      const button = group.createEl("button", { cls: "molbio-modal-segmented-btn", text: label, attr: { type: "button", "data-destination": id } });
      button.addEventListener("click", () => this.keepStill(button, () => this.setDestination(id)));
      this.destinationButtons.set(id, button);
    }
  }

  private setDestination(destination: TeamMemoryDestination): void {
    if (this.destination === destination) return;
    this.destination = destination;
    this.host.settings.teamMemoryDestination = destination;
    this.scheduleSettingsSave(0);
    this.renderDestination();
  }

  private renderDestination(): void {
    const copy = DESTINATION_COPY[this.destination];
    this.contentEl.dataset.destination = this.destination;
    for (const [id, button] of this.destinationButtons) {
      button.toggleClass("is-active", id === this.destination);
      button.setAttribute("aria-pressed", String(id === this.destination));
    }
    for (const [id, el] of this.destinationDescEls) {
      el.toggleClass("is-off", id !== this.destination);
      el.setAttribute("aria-hidden", String(id !== this.destination));
    }
    this.connectEl?.toggleClass("molbio-team-memory-hidden", this.destination === "markdown");
    this.otherToolsEl?.toggleClass("molbio-team-memory-hidden", this.destination !== "markdown");
    this.confirmSetting?.setDesc(copy.bodies);
    for (const [profile, el] of this.profileDescEls) el.setText(this.profileDescription(profile));
    this.profileSelect?.querySelectorAll("option").forEach((option) => {
      option.title = this.profileDescription(option.value === "knowledge" ? "knowledge" : "coordination");
    });
    this.renderPrivacy();
  }

  private setProfile(profile: TeamMemoryProfile): void {
    if (this.busy === "writing") {
      for (const [id, input] of this.profileInputs) input.checked = id === this.profile;
      if (this.profileSelect) this.profileSelect.value = this.profile;
      return;
    }
    if (this.profile === profile) return;
    this.profile = profile;
    // A knowledge write needs a fresh confirmation every time it is chosen.
    this.knowledgeConfirmed = false;
    this.confirmToggle?.setValue(false);
    this.host.settings.gbrainProfile = profile;
    this.scheduleSettingsSave(0);
    for (const [id, input] of this.profileInputs) {
      input.checked = id === profile;
      input.closest("label")?.toggleClass("is-selected", id === profile);
    }
    if (this.profileSelect) this.profileSelect.value = profile;
    // The footer's "Wrote N pages" belongs to the profile that wrote, so it goes back to its idle text
    // on a profile change. Only a write that worked clears; a failed write's line stays.
    if (this.resultNote?.parts) this.resultNote = null;
    this.renderWriteReason(this.writeBlockedReason());
    void this.reproject();
  }

  private renderPrivacy(): void {
    if (!this.privacyEl) return;
    this.privacyEl.empty();
    // The no-network fact leads what the profile shares, in place of an intro line on Pages.
    // A reassurance, so it reads in normal text, not muted like the rows that hold something back.
    const network = this.privacyEl.createDiv({ cls: "molbio-team-memory-privacy-row" });
    network.createEl("dt", { text: "Network" });
    network.createEl("dd", { text: DESTINATION_COPY[this.destination].network });
    // Grouped (Shares, Withheld, Excluded), a line per fact, so the card scans as one.
    for (const group of groupTeamMemoryPrivacy(describeTeamMemoryPrivacy(this.profile, this.includeExports, this.includeSequences))) {
      const row = this.privacyEl.createDiv({ cls: `molbio-team-memory-privacy-row is-${group.kind}` });
      row.createEl("dt", { text: group.label });
      for (const line of group.lines) row.createEl("dd", { text: line });
    }
    for (const [id, input] of this.profileInputs) {
      input.closest("label")?.toggleClass("is-selected", id === this.profile);
    }
    this.confirmSetting?.settingEl.toggleClass("molbio-team-memory-hidden", this.profile !== "knowledge");
    this.sequencesSetting?.settingEl.toggleClass("molbio-team-memory-hidden", this.profile !== "knowledge");
    // Connect follows the same state: its checklist, the search step (which names a page only once
    // this profile's pages are written) and the script line. While a preview is prepared the
    // steps keep their last content, as the list does, and the script line becomes inert until rechecked.
    if (this.keepsStaleView()) this.renderProjectCommand();
    else this.renderSetupSteps();
  }

  // ── Summary cards and pages table ───────────────────────────────────────

  private renderPagesSection(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-team-memory-section molbio-team-memory-pages" });
    // The view switch heads the dialog; progress shares its line, so reading notes adds no row.
    // That line is the title band, beside "Team memory", so it takes no row from the list.
    const titleEl = this.titleEl as HTMLElement | undefined;
    const titleRow = this.headEl = titleEl?.parentElement && typeof titleEl.insertAdjacentElement === "function"
      ? titleEl.insertAdjacentElement("afterend", titleEl.ownerDocument.createElement("div")) as HTMLElement
      : section.createDiv();
    titleRow.className = "molbio-team-memory-section-head";
    const views = titleRow.createDiv({ cls: "molbio-modal-segmented molbio-team-memory-views", attr: { role: "group", "aria-label": "View" } });
    for (const [view, label] of [["pages", "Pages"], ["options", "Options"]] as const) {
      const button = views.createEl("button", { cls: "molbio-modal-segmented-btn", text: label, attr: { type: "button", "data-view": view } });
      button.addEventListener("click", () => this.setView(view));
      this.viewButtons.set(view, button);
    }
    this.loadStatusEl = titleRow.createDiv({ cls: "molbio-team-memory-load-status" });
    // In Pages, Knowledge's permission takes the title band's free end, so picking it adds no row and
    // moves no list. Options keeps it under the profile cards (setView).
    this.consentEl = titleRow.createDiv({ cls: "molbio-team-memory-consent" });

    // Profile and Output folder are one row above the list, so neither sits behind the table.
    this.controlsEl = section.createDiv({ cls: "molbio-team-memory-controls" });
    const profileLabel = this.profilePickEl = this.controlsEl.createEl("label", { cls: "molbio-team-memory-profile-pick" });
    profileLabel.createSpan({ text: "Profile" });
    const profileSelect = this.profileSelect = profileLabel.createEl("select", { cls: "dropdown", attr: { "aria-label": "Profile" } });
    for (const profile of TEAM_MEMORY_PROFILES) {
      const option = profileSelect.createEl("option", { text: TEAM_MEMORY_PROFILE_COPY[profile].label, attr: { value: profile } });
      option.title = this.profileDescription(profile);
    }
    profileSelect.value = this.profile;
    profileSelect.addEventListener("change", () => this.setProfile(profileSelect.value === "knowledge" ? "knowledge" : "coordination"));
    // One bar over the list: the counts, which filter it, then the search, Show and Write, which wrap
    // under the counts together when the line is short.
    const bar = section.createDiv({ cls: "molbio-team-memory-bar" });
    this.cardsEl = bar.createDiv({ cls: "molbio-team-memory-cards" });
    const toolbar = bar.createDiv({ cls: "molbio-team-memory-toolbar" });
    const search = toolbar.createEl("input", {
      cls: "molbio-team-memory-search",
      attr: { type: "search", placeholder: "Filter pages", "aria-label": "Filter pages" },
    });
    search.value = this.query;
    search.addEventListener("input", () => {
      if (this.busy === "writing") { search.value = this.query; return; }
      this.query = search.value;
      this.filterChanged(false);
    });
    const filterLabel = toolbar.createEl("label", { cls: "molbio-team-memory-filter" });
    filterLabel.createSpan({ text: "Show" });
    this.filterSelect = filterLabel.createEl("select", { cls: "dropdown" });
    for (const option of TEAM_MEMORY_FILTERS) {
      this.filterSelect.createEl("option", { text: option.label, attr: { value: option.id } });
    }
    this.changedOption = this.filterSelect.createEl("option", { text: "New or updated", attr: { value: "changed", hidden: "" } });
    this.filterSelect.value = this.filter;
    this.filterSelect.addEventListener("change", () => {
      if (this.busy === "writing") { this.filterSelect!.value = this.filter; return; }
      this.filter = this.filterSelect?.value as PageFilter;
      this.filterChanged();
    });
    // The scope ends the filter row and reads as a sentence ("Write all eligible notes"), so it needs no
    // explainer line. The Will share count, unchanged by the filter in this scope, says the rest.
    const scopeLabel = toolbar.createEl("label", { cls: "molbio-team-memory-filter molbio-team-memory-scope-label" });
    scopeLabel.createSpan({ text: "Write" });
    const scopeSelect = scopeLabel.createEl("select", { cls: "dropdown molbio-team-memory-scope", attr: { "aria-label": "Pages to write" } });
    scopeSelect.createEl("option", { text: "All eligible notes", attr: { value: "all" } });
    scopeSelect.createEl("option", { text: "Only notes the filter shows", attr: { value: "selected" } });
    if (this.shareScope) scopeSelect.createEl("option", { text: "Notes reviewed in Share", attr: { value: "share" } });
    scopeSelect.value = this.projectionScope;
    scopeSelect.addEventListener("change", () => {
      if (this.busy === "writing") { scopeSelect.value = this.projectionScope; return; }
      this.projectionScope = scopeSelect.value === "share" && this.shareScope ? "share" : scopeSelect.value === "selected" ? "selected" : "all";
      void this.reproject();
    });
    this.scopeCountEl = toolbar.createDiv({ cls: "molbio-team-memory-scope-count", attr: { "aria-live": "polite" } });
    this.countEl = toolbar.createDiv({ cls: "molbio-team-memory-count", attr: { "aria-live": "polite" } });
    // Notes that need an ID sit under the counts, so the reason Write waits is in view on open.
    this.idsEl = section.createDiv({ cls: "molbio-team-memory-ids" });

    const split = this.splitEl = section.createDiv({ cls: "molbio-team-memory-split" });
    // The column names sit above the scrolling rows, not stuck inside them: a sticky header in a
    // scroller lets a sliver of the row above show over its top edge. The real header stays in the table for column
    // widths and screen readers; the row above holds the interactive sort controls.
    const wrap = split.createDiv({ cls: "molbio-team-memory-table-wrap" });
    // Two columns. The title cell also holds the note's open button, which names its path, and a muted
    // line for a path the title does not say or a status other than shared ("Shared" is screen-reader text).
    const shown = wrap.createDiv({ cls: "molbio-team-memory-table-head" })
      .createEl("table", { cls: "molbio-team-memory-table", attr: { role: "presentation" } }).createEl("thead").createEl("tr");
    const table = wrap.createDiv({ cls: "molbio-team-memory-table-body", attr: { tabindex: "-1" } })
      .createEl("table", { cls: "molbio-team-memory-table" });
    const head = table.createEl("thead").createEl("tr");
    // A row removed from the accessibility tree leaves its cells with no column name, so a collapsed row is
    // rendered at no height instead, its names in screen-reader-only text, and each cell is announced with its column.
    const sortHeaders = ([["title", "Title"], ["type", "Type"]] as const).map(([key, label]) => {
      const header = head.createEl("th", { attr: { scope: "col" } });
      header.createSpan({ cls: "molbio-sr-only", text: label });
      const button = shown.createEl("th").createEl("button", {
        cls: "molbio-team-memory-sort", text: label, attr: { type: "button" },
      });
      const icon = button.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(icon, "chevron-up");
      return { key, header, button, icon };
    });
    const syncSort = () => {
      for (const { key, header, button, icon } of sortHeaders) {
        const active = key === this.sort;
        header.setAttribute("aria-sort", active ? "ascending" : "none");
        button.setAttribute("aria-pressed", String(active));
        icon.hidden = !active;
      }
    };
    for (const { key, button } of sortHeaders) {
      button.addEventListener("click", () => {
        this.sort = this.sort === key ? null : key;
        syncSort();
        this.renderTable();
      });
    }
    syncSort();
    this.tableBody = table.createEl("tbody");
    // A title cut to one line shows in full on hover, as in the notebook index.
    const fullTitle = (event: Event) => {
      const el = (event.target as Element | null)?.closest?.<HTMLElement>(".molbio-team-memory-title-button");
      if (!el) return;
      const cut = el.scrollWidth > el.clientWidth + 1;
      if (cut === Boolean(el.dataset.cut)) return;
      if (cut) {
        el.dataset.cut = "1";
        setTooltip(el, el.textContent ?? "");
      } else {
        delete el.dataset.cut;
        setTooltip(el, "");
        el.removeAttribute("aria-label");
      }
    };
    this.tableBody.addEventListener("pointerover", fullTitle);
    this.tableBody.addEventListener("focusin", fullTitle);
    // The preview fills a cell the table sizes, so selecting a row never changes the split's height.
    this.previewEl = split.createDiv({ cls: "molbio-team-memory-preview-cell" }).createDiv({
      cls: "molbio-team-memory-preview",
      attr: { role: "region", "aria-label": "Generated page preview", tabindex: "-1" },
    });
  }

  /** Pages keeps the body still while the list and preview scroll; Options scrolls as one page. */
  private setView(view: "pages" | "options"): void {
    this.contentEl.dataset.view = view;
    for (const [id, button] of this.viewButtons) {
      button.toggleClass("is-active", id === view);
      button.setAttribute("aria-pressed", String(id === view));
    }
    // The search step names the page last previewed. In Options the permission sits under the profile
    // cards, so choosing Knowledge moves no card; Pages keeps it in the title band.
    if (view === "options") this.refreshConnect();
    else {
      if (this.stopSharingEl) this.stopSharingEl.open = false;
      this.renderProjectCommand();
    }
    this.placeConsent();
    this.contentEl.scrollTop = 0;
    if (this.scrollKeepEl) { this.scrollKeepEl.hidden = true; this.scrollKeepEl.style.removeProperty("height"); }
  }

  /**
   * Run a change that can shorten Options (Markdown hides Connect; Coordination hides two switches)
   * without moving the control just used. When the page gets shorter than the scroll position, the browser scrolls
   * back and everything moves; blank room at the end keeps the position, and shrinks again once the page is long enough.
   */
  private keepStill(anchor: HTMLElement | null | undefined, change: () => void, before = anchor?.getBoundingClientRect().top): void {
    const scroller = this.contentEl;
    const keep = this.scrollKeepEl;
    change();
    if (!anchor || !keep || before === undefined || this.contentEl.dataset.view !== "options") return;
    let held = keep.hidden ? 0 : parseFloat(keep.style.height) || 0;
    const shift = anchor.getBoundingClientRect().top - before;
    if (shift > 0) {
      // Scrolled back by `shift`: add the room the old position needs, measured from where the page really ends
      // (scrollHeight never reads below the view), then return to it.
      const target = scroller.scrollTop + shift;
      keep.hidden = false;
      const end = keep.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop
        + (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
      held += Math.max(0, target + scroller.clientHeight - end);
      keep.style.height = `${held}px`;
      scroller.scrollTop = target;
      return;
    }
    const slack = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    held = Math.max(0, held - Math.max(0, slack));
    keep.hidden = held <= 0;
    keep.style.height = held > 0 ? `${held}px` : "";
  }

  /**
   * In Pages the permission takes the title band's free end. Where the band would wrap it under the
   * switch (about 660–760 px of window), it sits beside the Profile menu instead, and the folder takes the next line.
   * Either place keeps its box under Coordination, unseen (CSS), so picking a profile moves nothing.
   */
  private placeConsent(): void {
    const consent = this.consentEl;
    const confirm = this.confirmSetting?.settingEl;
    if (!consent || !confirm) return;
    if (this.contentEl.dataset.view === "options") {
      this.profilesEl?.after(confirm);
      return;
    }
    consent.append(confirm);
    const band = this.headEl;
    const views = this.viewButtons.get("pages")?.parentElement;
    if (!band || !views) return;
    if (consent.parentElement !== band) band.append(consent);
    // Measured, not guessed: the band's fonts and the window decide whether the permission fits beside the switch.
    const switchBox = views.getBoundingClientRect();
    if (switchBox.height > 0 && consent.getBoundingClientRect().top >= switchBox.bottom - 1) this.profilePickEl?.after(consent);
    this.consentWidth = this.modalEl.clientWidth;
    if (!this.consentObserver && typeof ResizeObserver !== "undefined") {
      this.consentObserver = new ResizeObserver(() => {
        if (this.modalEl.clientWidth !== this.consentWidth && this.contentEl.dataset.view === "pages"
          && !consent.contains(consent.ownerDocument.activeElement)) this.placeConsent();
      });
      this.consentObserver.observe(this.modalEl);
    }
  }

  /** Options, scrolled to Connect to GBrain, open. */
  private showConnect(): void {
    this.setView("options");
    const connect = this.connectEl;
    if (!connect) return;
    connect.open = true;
    this.contentEl.scrollTop += connect.getBoundingClientRect().top - this.contentEl.getBoundingClientRect().top;
    connect.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
  }

  /** The folder holds pages MolBio wrote, so connecting them to GBrain is the next step. */
  private folderHasPages(): boolean {
    const check = this.outputCheck();
    return check.ok && check.state === "projection" && !this.outputRevoked;
  }

  private renderSummary(comparison?: TeamMemoryWriteComparison): void {
    const count = this.preview?.scopePaths?.length ?? 0;
    // The cards show the page and private-note counts, and the load status
    // shows progress, so this line adds only the notes the filter matches.
    if (!this.keepsStaleView()) {
      this.scopeCountEl?.setText(this.projectionScope === "selected"
        ? `${count} matching ${count === 1 ? "note" : "notes"}.`
        : "");
    }
    this.renderPrivacy();
    this.refreshChanges(comparison);
    if (this.preview) indexTeamMemoryPages(this.preview.rows);
    // The page opens beside the list, or under it in a narrow dialog (only a short window swaps them).
    if (this.preview && !this.selectedPath && this.contentEl.clientWidth > 0) {
      this.selectedPath = this.matchingRows(this.preview.rows)[0]?.sourcePath ?? null;
    }
    this.renderCards();
    this.renderTable();
    this.renderPreview();
    this.renderIdAssignments();
    this.updateWriteButton();
  }

  private compareWriteFolder(): TeamMemoryWriteComparison {
    const check = this.outputCheck();
    return check.ok ? compareTeamMemoryWriteFolder(check.path, check.state) : () => null;
  }

  /** Check the folder again whenever the preview or output folder changes. */
  private refreshChanges(comparison?: TeamMemoryWriteComparison): void {
    if (this.keepsStaleView()) return;
    this.changes = this.preview ? (comparison ?? this.compareWriteFolder())(this.preview.projection) : null;
  }

  private refreshPageChanges(): void {
    const hadMarks = changedPages(this.changes)?.size;
    this.refreshChanges();
    if (hadMarks || changedPages(this.changes)?.size) {
      this.renderCards();
      if (this.filter === "changed") this.renderTable();
      else this.tableBody?.querySelectorAll<HTMLElement>(".molbio-team-memory-change-slot")
        .forEach(slot => this.renderChangeMark(slot));
    }
  }

  private renderChangeMark(slot: HTMLElement): void {
    const mark = changedPages(this.changes)?.get(slot.dataset.pagePath ?? "");
    if ((mark ?? "") === slot.textContent) return;
    slot.empty();
    if (mark) slot.createSpan({ cls: "molbio-team-memory-change-mark", text: mark });
  }

  /** The idle footer shows interruptions and folder problems in place of the counts. */
  private changesNote(): { text: string; error: boolean; line?: TeamMemoryNoteParts } | null {
    const changes = this.changes;
    if (!changes) return null;
    if ("text" in changes) return changes;
    const line = describeTeamMemoryChanges(changes);
    return { text: line.head + line.cut, error: false, line };
  }

  /**
   * While a new preview is prepared, the counts, the ID list, the table and the page preview keep their
   * last content, dimmed, so nothing below them (Profile, the switches) jumps for the second it takes.
   */
  private keepsStaleView(): boolean {
    return !this.preview && this.busy === "projecting";
  }

  private renderCards(): void {
    if (!this.cardsEl || this.keepsStaleView()) return;
    this.cardsEl.empty();
    const value = changedPages(this.changes)?.size ?? 0;
    if (this.changedOption) this.changedOption.hidden = value === 0;
    if (!this.preview) return;
    const cards = [...teamMemorySummaryCards(this.preview.counts), {
      filter: "changed" as const, caption: "New or updated", value, text: `New or updated: ${value.toLocaleString()}`, tone: "changed",
    }];
    for (const card of cards) {
      // A zero count is noise; Will share always shows. The zero count of the filter Show picked is left out
      // too: Show names it, and a count appearing could wrap the bar and move the list.
      if (card.value === 0 && card.filter !== "shared") continue;
      const button = this.cardsEl.createEl("button", {
        cls: `molbio-team-memory-card is-${card.tone}`,
        attr: { type: "button", "aria-label": `${card.text}. Show these rows.`, "aria-pressed": String(this.filter === card.filter) },
      });
      button.toggleClass("is-active", this.filter === card.filter);
      button.createSpan({ cls: "molbio-team-memory-card-caption", text: card.caption });
      const value = button.createSpan({ cls: "molbio-team-memory-card-value", text: card.value.toLocaleString() });
      if (card.filter === "shared") value.createSpan({ cls: "molbio-team-memory-card-unit", text: card.value === 1 ? " page" : " pages" });
      button.addEventListener("click", () => {
        if (this.busy === "writing") return;
        this.filter = card.filter;
        if (this.filterSelect) this.filterSelect.value = card.filter;
        this.filterChanged();
      });
    }
  }

  private matchingRows(rows: TeamMemoryRow[], marks = changedPages(this.changes)): TeamMemoryRow[] {
    const group = filterTeamMemoryRows(rows, this.filter === "changed" ? "shared" : this.filter);
    return searchTeamMemoryPages(this.filter === "changed"
      ? group.filter((row) => row.page && marks?.has(row.page.relativePath)) : group, this.query);
  }

  private currentScopePaths(all: TeamMemoryPreview, comparison?: TeamMemoryWriteComparison): string[] | undefined {
    if (this.projectionScope === "share") return this.shareScope!.included.map(note => note.path);
    return this.projectionScope === "all" ? undefined
      : this.matchingRows(all.rows, comparison ? changedPages(comparison(all.projection)) : null).map((row) => row.sourcePath);
  }

  private filterChanged(renderCards = true): void {
    this.retainedLeftOut.clear();
    if (this.projectionScope === "selected") { void this.reproject(); return; }
    // Beside the list, the page follows the filter, so "Needs attention" opens on the first issue.
    const rows = this.preview ? this.matchingRows(this.preview.rows) : [];
    const moved = !rows.some((row) => row.sourcePath === this.selectedPath) && rows.length > 0 && this.contentEl.clientWidth > 0;
    if (moved) this.selectedPath = rows[0].sourcePath;
    this.renderTable(rows);
    if (renderCards) this.renderCards();
    if (moved) this.renderPreview();
  }

  private renderTable(rows?: TeamMemoryRow[]): void {
    if (!this.tableBody) return;
    const token = ++this.tableRenderToken;
    if (this.tableTimer !== null) window.clearTimeout(this.tableTimer);
    this.tableTimer = null;
    const split = this.splitEl;
    if (this.keepsStaleView()) {
      split?.addClass("is-stale");
      split?.setAttribute("aria-busy", "true");
      return;
    }
    // The split keeps its stale height until the new rows are all in, then takes its own.
    if (split?.classList.contains("is-stale")) split.style.minHeight = `${split.offsetHeight}px`;
    split?.removeClass("is-stale");
    split?.removeAttribute("aria-busy");
    const settle = () => { if (split) split.style.removeProperty("min-height"); };
    const changePath = this.shareChangePath;
    const focusPath = this.shareFocusPath;
    this.shareChangePath = null;
    this.shareFocusPath = null;
    const scroller = changePath ? this.tableBody.closest<HTMLElement>(".molbio-team-memory-table-body") : null;
    if (!this.preview) {
      this.tableBody.empty();
      this.countEl?.setText("");
      settle();
      return;
    }
    rows ??= this.matchingRows(this.preview.rows);
    if (this.retainedLeftOut.size) {
      const present = new Set(rows.map(row => row.sourcePath));
      for (const row of this.allPreview?.rows ?? []) {
        if (row.status === "private" && this.retainedLeftOut.has(row.sourcePath) && !present.has(row.sourcePath)) rows.push(row);
      }
      if (!this.sort) rows.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
    }
    const sort = this.sort;
    if (sort) rows.sort((a, b) => a[sort].localeCompare(b[sort]) || (sort === "type" ? a.title.localeCompare(b.title) : 0));
    const shown = rows.slice(0, TABLE_ROW_LIMIT);
    const shownPaths = scroller ? new Set(shown.map(row => row.sourcePath)) : null;
    const surviving = shownPaths ? Array.from(this.tableBody.querySelectorAll<HTMLElement>(".molbio-team-memory-row"))
      .filter(row => shownPaths.has(row.dataset.path ?? "")) : [];
    const viewportTop = scroller?.getBoundingClientRect().top ?? 0;
    const anchor = surviving.find(row => row.getBoundingClientRect().bottom > viewportTop)
      ?? surviving.find(row => row.dataset.path === changePath) ?? surviving.at(-1);
    const anchorTop = anchor?.getBoundingClientRect().top ?? 0;
    this.tableBody.empty();
    // The table shows its own rows; the count speaks only when rows are cut.
    this.countEl?.setText(rows.length > shown.length
      ? `Showing ${shown.length.toLocaleString()} of ${rows.length.toLocaleString()}. Narrow the filter to see the rest.`
      : "");
    if (shown.length === 0) {
      this.tableBody.createEl("tr").createEl("td", {
        cls: "molbio-team-memory-empty",
        text: this.query.trim() ? "No rows match this filter." : "No rows in this group.",
        attr: { colspan: "2" },
      });
      settle();
      if (focusPath !== null) scroller?.focus({ preventScroll: true });
      return;
    }
    // A row shows its path when its title is not its file name, or when another row has the same title.
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const row of shown) (seen.has(row.title) ? repeated : seen).add(row.title);
    const needsId = new Set(this.idAssignments.map((assignment) => assignment.path));
    let index = 0;
    const renderChunk = () => {
      if (token !== this.tableRenderToken) return;
      const deadline = changePath ? Infinity : performance.now() + 8;
      do {
        this.renderRow(shown[index], index, shown, repeated, needsId);
        index++;
      } while (index < shown.length && performance.now() < deadline);
      this.tableTimer = index < shown.length ? window.setTimeout(renderChunk, 0) : null;
      if (this.tableTimer === null) settle();
    };
    renderChunk();
    if (!scroller) return;
    const renderedRows = Array.from(this.tableBody.querySelectorAll<HTMLElement>(".molbio-team-memory-row"));
    const restoredAnchor = anchor && renderedRows.find(row => row.dataset.path === anchor.dataset.path);
    if (restoredAnchor) scroller.scrollTop += restoredAnchor.getBoundingClientRect().top - anchorTop;
    // Focus that was on the control moves to the one now in its place, or stays in the list if the row left it.
    if (focusPath === null) return;
    const row = renderedRows.find(tr => tr.dataset.path === focusPath);
    (row?.querySelector<HTMLElement>(".molbio-team-memory-unshare") ?? scroller).focus({ preventScroll: true });
  }

  private renderRow(row: TeamMemoryRow, index: number, shown: TeamMemoryRow[], repeated: Set<string>, needsId: Set<string>): void {
    if (!this.tableBody) return;
    const tr = this.tableBody.createEl("tr", { cls: "molbio-team-memory-row" });
    tr.dataset.path = row.sourcePath;
    tr.toggleClass("is-selected", row.sourcePath === this.selectedPath);
    const titleCell = tr.createEl("td");
    const name = titleCell.createDiv({ cls: "molbio-team-memory-name" });
    const select = name.createEl("button", {
      cls: "molbio-team-memory-title-button",
      text: row.title,
      attr: { type: "button", "aria-pressed": String(row.sourcePath === this.selectedPath) },
    });
    select.addEventListener("click", () => this.selectRow(row.sourcePath));
    select.addEventListener("keydown", (event) => {
      const next = event.key === "ArrowDown" ? shown[index + 1] : event.key === "ArrowUp" ? shown[index - 1] : undefined;
      if (!next) return;
      event.preventDefault();
      this.selectRow(next.sourcePath);
      const buttons = this.tableBody?.querySelectorAll<HTMLButtonElement>(".molbio-team-memory-title-button");
      // The list scrolls just enough to show the new row; nothing else moves.
      const target = buttons?.[event.key === "ArrowDown" ? index + 1 : index - 1];
      target?.focus({ preventScroll: true });
      target?.closest("tr")?.scrollIntoView({ block: "nearest" });
    });
    this.renderShareControl(name, row);
    // One icon opens the note. It shows on the hovered, focused or selected row; its name gives the path.
    const open = name.createEl("button", {
      cls: "clickable-icon molbio-team-memory-source-link",
      attr: { type: "button", "aria-label": `Open ${row.sourcePath}` },
    });
    setIcon(open, "external-link");
    open.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.openSource(row.sourcePath);
    });
    // Every row keeps the mark's room, so Undo lands where Don't share was when the row loses its page.
    const slot = name.createSpan({ cls: "molbio-team-memory-change-slot" });
    if (row.page) {
      slot.dataset.pagePath = row.page.relativePath;
      this.renderChangeMark(slot);
    }
    // Under the title, muted: the path where the title does not say it, then any status but shared.
    const file = row.sourcePath.split("/").pop()?.replace(/\.md$/i, "") ?? "";
    if (file !== row.title || repeated.has(row.title)) titleCell.createDiv({ cls: "molbio-team-memory-path", text: row.sourcePath });
    const status = titleCell.createDiv({ cls: `molbio-team-memory-status is-${row.status}` });
    status.createSpan({ cls: `molbio-team-memory-status-label${row.status === "shared" ? " molbio-sr-only" : ""}`, text: row.statusLabel });
    if (row.reason && row.reason !== row.statusLabel) status.createSpan({ cls: "molbio-team-memory-status-reason", text: row.reason });
    if (needsId.has(row.sourcePath)) status.createSpan({ cls: "molbio-team-memory-status-reason", text: "Needs an ID" });
    if (row.status === "shared" && row.attention.length > 0) {
      status.createSpan({
        cls: "molbio-team-memory-status-attention",
        text: row.attention.length === 1 ? "1 issue to review" : `${row.attention.length} issues to review`,
      });
    }
    tr.createEl("td", { cls: "molbio-team-memory-type", text: row.type });
    tr.addEventListener("click", () => this.selectRow(row.sourcePath));
  }

  // ── Don't share ──────────────────────────────────────────

  private canLeaveOut(row: TeamMemoryRow): boolean {
    if (this.projectionScope === "share" || row.status !== "shared" || !row.page) return false;
    const path = row.sourcePath;
    const source = teamMemoryShareSource(this.collection, path);
    return !isTeamMemoryExportCopy(this.collection, path)
      && !isTeamInventoryProtectedWrite(this.app.vault, source?.sourcePath ?? path, source?.sourceText, source?.sourceText);
  }

  /** Don't share beside the open icon, shown as it is; once the note is left out, Undo in the same place, in view. */
  private renderShareControl(parent: HTMLElement, row: TeamMemoryRow): void {
    if (this.projectionScope === "share") return;
    const left = this.leftOut.get(row.sourcePath);
    const undo = left && row.status === "private" ? left : null;
    if (!undo && !this.canLeaveOut(row)) return;
    const button = parent.createEl("button", {
      cls: `clickable-icon molbio-team-memory-unshare${undo ? " is-undo" : ""}`,
      attr: { type: "button", "aria-label": undo ? `Undo: share ${row.title} again` : `Don't share ${row.title}` },
    });
    setIcon(button, undo ? "undo-2" : "eye-off");
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (undo) void this.undoDontShare(undo);
      else void this.dontShare(row);
    });
  }

  private busyRefusal(): string {
    return this.busy === "writing" ? "Team memory is writing. Try again when it finishes." : "Team memory is reading notes. Try again in a moment.";
  }

  /** The row's own control had focus, so focus follows it into the redrawn list. */
  private shareControlFocused(path: string): boolean {
    const active = document.activeElement;
    return !!active?.closest?.(".molbio-team-memory-unshare") && active.closest<HTMLElement>(".molbio-team-memory-row")?.dataset.path === path;
  }

  /** Marks the note private through MolBio's privacy writer, offers Undo, then reads the vault again. */
  private async dontShare(row: TeamMemoryRow): Promise<void> {
    if (this.busy) { notify.warn(this.busyRefusal()); return; }
    if (!this.canLeaveOut(row)) return;
    const path = row.sourcePath;
    const source = teamMemoryShareSource(this.collection, path);
    if (!this.preview?.rows.includes(row) || source?.sourcePath !== path || !source.revision) {
      notify.warn(teamMemoryPreviewChanged().message);
      return;
    }
    const focused = this.shareControlFocused(path);
    // Blocks Write, Refresh, Assign IDs and a second click until the vault is read again.
    this.busy = "writing";
    let record: TeamMemoryLeftOut | null;
    try {
      record = await leaveTeamMemoryNoteOut(this.app, path, row.title, source.revision);
    } catch (error) {
      this.busy = null;
      notify.warn(error instanceof Error ? error.message : String(error));
      return;
    }
    if (record) this.offerUndo(record);
    else notify.ok(`Marked "${row.title}" private.`);
    this.refreshAfterShareChange(path, focused);
  }

  private offerUndo(record: TeamMemoryLeftOut): void {
    this.retainedLeftOut.add(record.path);
    this.leftOut.get(record.path)?.hideNotice();
    const fragment = document.createDocumentFragment();
    fragment.append(`Marked "${record.name}" private, so team memory leaves it out. `);
    const undo = fragment.appendChild(document.createElement("button"));
    undo.type = "button";
    undo.textContent = "Undo";
    const entry = { record, hideNotice: () => {} };
    undo.addEventListener("click", () => void this.undoDontShare(entry));
    const notice = notify.actionable(fragment, 10000);
    entry.hideNotice = () => notice.hide();
    this.leftOut.set(record.path, entry);
  }

  /** Puts the note's bytes back only while it holds exactly what Don't share wrote; otherwise says so and does nothing. */
  private async undoDontShare(entry: { record: TeamMemoryLeftOut; hideNotice: () => void }): Promise<void> {
    const { record } = entry;
    if (this.leftOut.get(record.path) !== entry) { notify.warn(`Undo is no longer available for “${record.name}”.`); return; }
    if (this.busy) { notify.warn(this.busyRefusal()); return; }
    const focused = this.shareControlFocused(record.path);
    this.busy = "writing";
    try {
      await restoreTeamMemoryNote(this.app, record);
    } catch (error) {
      notify.warn(error instanceof Error ? error.message : String(error));
      if (!(error instanceof TeamMemoryShareRefusal && error.final)) {
        this.busy = null;
        this.updateWriteButton();
        return;
      }
      // A final refusal leaves nothing to undo; the list shows what the note holds.
      this.leftOut.delete(record.path);
      this.retainedLeftOut.delete(record.path);
      entry.hideNotice();
      this.refreshAfterShareChange(record.path, focused);
      return;
    }
    this.leftOut.delete(record.path);
    this.retainedLeftOut.delete(record.path);
    entry.hideNotice();
    notify.ok(`Restored "${record.name}" as it was.`);
    this.refreshAfterShareChange(record.path, focused);
  }

  /** Reads the vault again, as Refresh preview does; the list and another row's page keep their place. A closed dialog
   * reads on its next open. */
  private refreshAfterShareChange(path: string, focused: boolean): void {
    this.busy = null;
    if (!this.tableBody) return;
    this.shareChangePath = path;
    this.shareFocusPath = focused ? path : null;
    this.keepPageScroll = this.selectedPath && this.selectedPath !== path && this.previewEl
      ? { path: this.selectedPath, top: this.previewEl.scrollTop } : null;
    void this.loadPreview(true);
  }

  private selectRow(path: string): void {
    this.selectedPath = path;
    this.tableBody?.querySelectorAll<HTMLElement>(".molbio-team-memory-row").forEach((tr) => {
      const selected = tr.dataset.path === path;
      tr.toggleClass("is-selected", selected);
      tr.querySelector(".molbio-team-memory-title-button")?.setAttribute("aria-pressed", String(selected));
    });
    this.renderPreview();
  }

  private renderPreview(): void {
    const pane = this.previewEl;
    if (!pane || this.keepsStaleView()) return;
    pane.empty();
    pane.scrollTop = 0;
    const row = this.previewRow(this.selectedPath);
    // After Don't share or Undo on another row, the page in view stays where it was, once it is drawn.
    const keep = this.keepPageScroll;
    this.keepPageScroll = null;
    if (keep && keep.path === row?.sourcePath) queueMicrotask(() => { pane.scrollTop = keep.top; });
    if (!row) {
      pane.createEl("p", {
        cls: "molbio-team-memory-preview-empty",
        text: this.preview ? "Pick a page in the list."
          : (this.previewDropped || this.loadFailed) && this.busy !== "reading" && this.busy !== "projecting" ? this.refreshReason()
            : "Preparing pages…",
      });
      return;
    }
    // The page opens as its reader sees it in Obsidian, title first, as the note's inline title. One
    // icon switches to the exact Markdown that MolBio writes.
    const header = pane.createDiv({ cls: "molbio-team-memory-preview-header" });
    const heading = header.createDiv({ cls: "molbio-team-memory-preview-heading" });
    heading.createDiv({ cls: "molbio-team-memory-preview-title", text: row.title });
    heading.createDiv({
      cls: "molbio-team-memory-preview-meta",
      text: row.page ? row.page.relativePath : `${row.statusLabel}: ${row.reason}`,
    });
    if (row.page) {
      const label = this.previewSource ? "Show the page" : "Show the Markdown";
      const toggle = header.createEl("button", {
        cls: "clickable-icon molbio-team-memory-preview-source",
        attr: { type: "button", "aria-label": label, "aria-pressed": String(this.previewSource) },
      });
      setIcon(toggle, this.previewSource ? "file-text" : "code");
      setTooltip(toggle, label);
      toggle.addEventListener("click", () => {
        this.previewSource = !this.previewSource;
        this.renderPreview();
        pane.querySelector<HTMLElement>(".molbio-team-memory-preview-source")?.focus({ preventScroll: true });
      });
    }
    if (row.attention.length > 0) {
      const list = pane.createEl("ul", { cls: "molbio-team-memory-preview-attention" });
      let last: HTMLElement | null = null;
      for (const item of row.attention) last = list.createEl("li", { text: item });
      // The fix is in the note, one click away.
      last?.append(" ");
      last?.createEl("button", { cls: "molbio-team-memory-link", text: "Open note", attr: { type: "button" } })
        .addEventListener("click", () => void this.openSource(row.sourcePath));
    }
    if (!row.page) {
      pane.createEl("p", { cls: "molbio-team-memory-preview-empty", text: "MolBio writes no page for this note." });
      return;
    }
    // What the page leaves out, beside what it shares: the profile's withheld body, then this page's own cuts.
    const body = this.profile === "coordination";
    const keys = row.page.omittedFields;
    const removed = row.page.redactions;
    if (body || keys.length > 0 || removed.length > 0) {
      const facts = pane.createEl("dl", { cls: "molbio-team-memory-preview-facts" });
      if (body || keys.length > 0) {
        facts.createEl("dt", { text: "Held back" });
        const dd = facts.createEl("dd", { text: body ? "note body" : "" });
        // A withheld property shows as its key, as written in the note.
        keys.forEach((key, index) => {
          if (body || index > 0) dd.append(", ");
          dd.createEl("code", { text: key });
        });
      }
      if (removed.length > 0) {
        facts.createEl("dt", { text: "Removed" });
        facts.createEl("dd", { text: removed.join(", ") });
      }
    }
    const page = pane.createDiv({ cls: "molbio-team-memory-page markdown-rendered" });
    page.hidden = this.previewSource;
    this.renderPageMarkdown(page, row.page.markdown, row.title);
    const source = pane.createEl("pre", {
      cls: "molbio-team-memory-preview-text",
      text: row.page.markdown,
      attr: { tabindex: "0", "aria-label": `Generated page for ${row.title}` },
    });
    source.hidden = !this.previewSource;
  }

  /**
   * The page's properties and text, set as an Obsidian note. It is built from the page's own lines with
   * no HTML, images or embeds, so the preview loads nothing, and a link between pages shows that page here: it never
   * opens or creates a vault note.
   */
  private renderPageMarkdown(el: HTMLElement, markdown: string, title: string): void {
    const lines = markdown.split("\n");
    let i = 0;
    if (lines[0] === "---") {
      const end = lines.indexOf("---", 1);
      if (end > 0) {
        // Like Obsidian's Properties: a fold, a type icon per key, and a list as pills.
        const fold = el.createEl("details", { cls: "molbio-team-memory-page-props-fold" });
        fold.open = this.propsOpen;
        fold.addEventListener("toggle", () => { this.propsOpen = fold.open; });
        fold.createEl("summary", { text: "Properties" });
        const props = fold.createEl("dl", { cls: "molbio-team-memory-page-props" });
        for (const line of lines.slice(1, end)) {
          const match = line.match(/^([^:\s][^:]*):\s?(.*)$/);
          // A line that is not "key: value" stays in view with the property above it.
          if (!match) { props.lastElementChild?.append(` ${line.trim()}`); continue; }
          let value: unknown = match[2];
          try { value = JSON.parse(match[2]); } catch { /* a bare YAML scalar */ }
          const dt = props.createEl("dt");
          setIcon(dt.createSpan({ cls: "molbio-team-memory-page-prop-icon", attr: { "aria-hidden": "true" } }),
            match[1] === "tags" ? "tags" : Array.isArray(value) ? "list" : "text");
          dt.append(match[1]);
          this.renderPropertyValue(props.createEl("dd"), value);
        }
        i = end + 1;
      }
    }
    let block: HTMLElement | null = null;
    let quoteBreak = false;
    let blockKind = "";
    let fence: string[] | null = null;
    let leading = true;
    const close = () => { block = null; blockKind = ""; };
    const open = (kind: string, make: () => HTMLElement): HTMLElement => {
      if (blockKind !== kind || !block) { block = make(); blockKind = kind; }
      return block;
    };
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (fence) {
        if (/^\s*```/.test(line)) { el.createEl("pre").createEl("code", { text: fence.join("\n") }); fence = null; }
        else fence.push(line);
        continue;
      }
      if (/^\s*```/.test(line)) { close(); fence = []; continue; }
      if (!line.trim()) { close(); continue; }
      const first = leading;
      leading = false;
      // A table keeps its rows as written, one line each.
      if (/^\s*\|/.test(line)) {
        const table = open("table", () => el.createEl("pre"));
        table.append(table.childNodes.length ? `\n${line}` : line);
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        close();
        // The title already heads the pane, as Obsidian's inline title does; only the page's leading H1 is skipped.
        if (first && heading[1].length === 1 && heading[2].trim() === title) continue;
        this.renderInline(el.createEl(`h${heading[1].length}` as "h2"), heading[2]);
        continue;
      }
      const quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        // Empty quoted lines separate paragraphs. A single newline only wraps text.
        const text = quote[1].trim();
        if (!text) {
          if (blockKind !== "quote") close();
          quoteBreak = true;
          continue;
        }
        const q = open("quote", () => el.createEl("blockquote"));
        const paragraph = (!quoteBreak && (q.lastElementChild as HTMLElement | null)) || q.createEl("p");
        quoteBreak = false;
        if (paragraph.childNodes.length) paragraph.append(" ");
        this.renderInline(paragraph, text);
        continue;
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      if (bullet) { this.renderInline(open("ul", () => el.createEl("ul")).createEl("li"), bullet[1]); continue; }
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (numbered) { this.renderInline(open("ol", () => el.createEl("ol")).createEl("li"), numbered[1]); continue; }
      const para = open("p", () => el.createEl("p"));
      if (para.childNodes.length > 0) para.append(" ");
      this.renderInline(para, line.trim());
    }
    if (fence) el.createEl("pre").createEl("code", { text: fence.join("\n") });
  }

  /** Bold, code, emphasis and links; everything else stays text. A web or image link shows its address too, muted. */
  private renderInline(parent: HTMLElement, text: string): void {
    const pattern = /\*\*[^*]+\*\*|`[^`]+`|!?\[\[[^\]]+\]\]|!?\[[^\]]*\]\([^)\s]+\)|(?<![\w*])\*[^*\s][^*]*\*(?![\w*])|(?<!\w)_[^_\s][^_]*_(?!\w)/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      if (at > last) parent.append(text.slice(last, at));
      const token = match[0];
      if (token.startsWith("**")) this.renderInline(parent.createEl("strong"), token.slice(2, -2));
      else if (token.startsWith("`")) parent.createEl("code", { text: token.slice(1, -1) });
      else if (/^!?\[\[/.test(token)) {
        const [target, alias] = token.replace(/^!/, "").slice(2, -2).split("|");
        this.renderPageLink(parent, target.trim(), alias?.trim());
      } else if (/^!?\[/.test(token)) {
        // Nothing is fetched: an image shows its words and address as text, like a web link.
        const link = token.match(/^!?\[([^\]]*)\]\(([^)\s]+)\)$/);
        if (link?.[1]) parent.append(link[1], " ");
        parent.createSpan({ cls: "molbio-team-memory-page-ref", text: link?.[1] ? `(${link?.[2]})` : link?.[2] ?? token });
      } else this.renderInline(parent.createEl("em"), token.slice(1, -1));
      last = at + token.length;
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  /** A property's value, parsed from the JSON the projection writes: a list as pills, a page path as a link to that page. */
  private renderPropertyValue(dd: HTMLElement, value: unknown): void {
    const list = Array.isArray(value);
    for (const item of list ? value : [value]) {
      const host = list ? dd.createSpan({ cls: "molbio-team-memory-pill" }) : dd;
      if (typeof item === "string" && this.pageRow(item)) this.renderPageLink(host, item);
      else host.append(typeof item === "string" ? item : JSON.stringify(item));
    }
  }

  /** The list row whose page a link names, as "molbio/constructs/x" with or without ".md". */
  private pageRow(target: string): TeamMemoryRow | null {
    if (this.pageIndexFor !== this.preview) {
      this.pageIndexFor = this.preview;
      this.pageIndex = new Map((this.preview?.rows ?? []).filter((row) => row.page)
        .map((row) => [row.page!.relativePath.replace(/\.md$/i, ""), row] as const));
    }
    return this.pageIndex.get(target.replace(/^\.\//, "").replace(/\.md$/i, "")) ?? null;
  }

  private renderPageLink(parent: HTMLElement, target: string, alias?: string): void {
    const row = this.pageRow(target);
    if (!row) {
      // A link to no page here keeps its written target in view, after any alias.
      if (alias && alias !== target) parent.append(alias, " ");
      parent.createSpan({ cls: "molbio-team-memory-page-ref", text: alias && alias !== target ? `(${target})` : target });
      return;
    }
    const link = parent.createEl("button", { cls: "molbio-team-memory-link molbio-team-memory-page-link", text: alias || row.title, attr: { type: "button" } });
    setTooltip(link, row.page!.relativePath);
    link.addEventListener("click", () => {
      this.selectRow(row.sourcePath);
      Array.from(this.tableBody?.querySelectorAll<HTMLElement>(".molbio-team-memory-row") ?? [])
        .find((tr) => tr.dataset.path === row.sourcePath)?.scrollIntoView({ block: "nearest" });
      this.previewEl?.focus({ preventScroll: true });
    });
  }

  private async openSource(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      notify.openFailed(path);
      return;
    }
    this.close();
    await this.app.workspace.getLeaf(false).openFile(file, { active: true });
  }

  // ── Writing ─────────────────────────────────────────────────────────────

  private renderWriteSection(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-team-memory-section molbio-team-memory-write" });
    // The folder sits in the row above the list; its status is its description line.
    const output = new Setting(this.controlsEl ?? section)
      .setName("Output folder")
      .addText((text) => {
        text.setPlaceholder(TEAM_MEMORY_OUTPUT_EXAMPLE);
        text.setValue(this.host.settings.gbrainOutputFolder ?? "");
        text.inputEl.addClass("molbio-team-memory-output-input");
        this.outputInputEl = text.inputEl;
        text.onChange((value) => {
          if (this.busy === "writing") { text.setValue(this.host.settings.gbrainOutputFolder ?? ""); return; }
          this.removalConfirmation = null;
          this.host.settings.gbrainOutputFolder = value.trim();
          this.scheduleSettingsSave(400);
          this.updateOutputStatus();
          if (this.projectionScope === "selected" && this.filter === "changed") void this.reproject();
          else this.refreshPageChanges();
          this.setResult("");
          this.renderSetupSteps();
          this.updateWriteButton();
        });
      });
    this.outputStatusEl = output.descEl;
    this.outputStatusEl.addClass("molbio-team-memory-output-status");
    this.outputStatusEl.id = OUTPUT_STATUS_ID;
    // The status is one line under the field, not beside it, so its
    // length never changes the field's width. A ~ path or a symlink adds where
    // it really leads, with the end of the path kept in view.
    const line = output.controlEl.createDiv({ cls: "molbio-team-memory-output-line" });
    line.appendChild(this.outputStatusEl);
    const pathEl = this.outputPathEl = line.createSpan({ cls: "molbio-team-memory-output-path", attr: { id: OUTPUT_PATH_ID } });
    pathEl.createSpan({ text: "→", attr: { "aria-hidden": "true" } });
    pathEl.createSpan({ cls: "molbio-sr-only", text: "Resolves to " });
    pathEl.createSpan().createEl("bdi", { attr: { dir: "ltr" } });

    // The footer shows the result to the eye; this line speaks it once, in either view.
    this.resultEl = section.createDiv({ cls: "molbio-team-memory-result molbio-sr-only" });
    this.resultEl.setAttribute("aria-live", "polite");
    this.lastEl = section.createDiv({ cls: "molbio-team-memory-last" });
    this.renderLastProjection();
  }

  /** Two optional absolute paths that make the GBrain commands runnable as pasted. The plugin never reads either file. */
  private renderGBrainPathSetting(section: HTMLElement, kind: "addon" | "connection"): void {
    const key = kind === "addon" ? "gbrainAddonFolder" : "gbrainConnectionFile";
    // These build the commands only, so they live with them; the status is the description line.
    const setting = new Setting(section)
      .setName(kind === "addon" ? "GBrain add-on folder" : "Connection file")
      .addText((text) => {
        text.setPlaceholder(kind === "addon" ? "/path/to/obsidian-molbio/addons/gbrain" : "/path/to/reviewed-local-connection.json");
        text.setValue(this.host.settings[key] ?? "");
        text.inputEl.addClass("molbio-team-memory-output-input");
        text.inputEl.addClass(kind === "addon" ? "molbio-team-memory-addon-input" : "molbio-team-memory-connection-input");
        text.onChange((value) => {
          this.host.settings[key] = value.trim();
          this.scheduleSettingsSave(400);
          this.checkSetupPath(kind);
          this.renderSetupSteps();
        });
      });
    const status = setting.descEl;
    status.addClass("molbio-team-memory-output-status", `molbio-team-memory-${kind}-status`);
    this.checkSetupPath(kind);
  }

  private checkSetupPath(kind: "addon" | "connection"): void {
    const key = kind === "addon" ? "gbrainAddonFolder" : "gbrainConnectionFile";
    let check = validateTeamMemoryAbsolutePath(this.host.settings[key] ?? "", kind);
    if (check.ok) {
      // A regular helper also proves its parent path is a directory.
      const file = kind === "addon" ? join(check.path, "bin", "molbio-gbrain.mjs") : check.path;
      let isFile = false;
      try { isFile = statSync(file, { throwIfNoEntry: false })?.isFile() === true; } catch { /* File is unavailable. */ }
      if (!isFile) {
        check = { ok: false, empty: false, message: kind === "addon"
          ? "Choose a folder with bin/molbio-gbrain.mjs." : "Choose an existing connection file." };
      }
    }
    this.setupPathChecks.set(kind, check);
    const status = this.connectEl?.querySelector<HTMLElement>(`.molbio-team-memory-${kind}-status`);
    if (check.ok) setInlineStatus(status, kind === "addon" ? "Commands run the add-on from this folder." : "Commands use this connection file.");
    else {
      const idle = kind === "addon" ? "The addons/gbrain folder from the GBrain add-on ZIP or a copy of the MolBio source repository." : "Your reviewed local connection JSON.";
      setInlineStatus(status, check.empty ? idle : check.message, { error: !check.empty });
    }
  }

  private renderIdAssignments(): void {
    if (!this.idsEl || this.keepsStaleView()) return;
    this.idsEl.empty();
    this.assignButton = null;
    if (!this.idAssignments.length) return;
    const n = this.idAssignments.length;
    // More than three fold, so the table stays on the first screen. Assign follows the list either way,
    // so every note it edits is in view before it can be pressed.
    let host: HTMLElement = this.idsEl;
    if (n > 3) {
      const fold = this.idsEl.createEl("details", { cls: "molbio-team-memory-ids-fold" });
      fold.open = this.idsOpen;
      fold.addEventListener("toggle", () => { this.idsOpen = fold.open; });
      fold.createEl("summary", { text: `${n} ${n === 1 ? "note needs" : "notes need"} a MolBio ID` });
      host = fold;
    } else {
      // Say what is missing, then the one button that adds it.
      this.idsEl.createEl("p", { text: n === 1 ? "This note needs a MolBio ID:" : `These ${n} notes need a MolBio ID:` });
    }
    const list = host.createEl("ul");
    for (const assignment of this.idAssignments) list.createEl("li", { text: `${assignment.path} → ${assignment.id}` });
    this.assignButton = host.createEl("button", { cls: "mod-cta", text: "Assign IDs", attr: { type: "button" } });
    this.assignButton.disabled = this.busy !== null;
    this.assignButton.addEventListener("click", () => void this.assignMissingIds());
  }

  private async assignMissingIds(): Promise<void> {
    if (this.busy || !this.idAssignments.length) return;
    const session = this.captureModalSession();
    const assignments = this.idAssignments;
    this.busy = "writing";
    this.updateWriteButton();
    try {
      await applyTeamMemoryMissingIds(this.app, assignments);
      if (!this.isModalSessionCurrent(session)) return;
      this.idAssignments = [];
      this.preview = null;
      this.previewDropped = true;
      this.allPreview = null;
      this.collection = null;
      this.removalConfirmation = null;
      this.knowledgeConfirmed = false;
      this.confirmToggle?.setValue(false);
      this.renderSummary();
      this.setResult(this.projectionScope === "share"
        ? "IDs assigned; refresh Share and review again before writing."
        : "IDs assigned; refresh the preview before writing.");
    } catch (error) {
      if (this.isModalSessionCurrent(session)) {
        const message = error instanceof Error ? error.message : "Could not assign IDs; refresh and review again.";
        this.setResult(message, true);
        // The footer keeps saying Assign is needed, so the refusal shows beside the button it answers.
        let line = this.idsEl?.querySelector<HTMLElement>(".molbio-team-memory-ids-error") ?? null;
        if (!line && this.assignButton) {
          line = document.createElement("div");
          line.className = "molbio-team-memory-ids-error";
          this.assignButton.after(line);
        }
        setInlineStatus(line, message, { error: true });
      }
    } finally {
      this.busy = null;
      if (this.isModalSessionCurrent(session)) this.updateWriteButton();
    }
  }

  /** No line until a projection has been written. */
  private renderLastProjection(): void {
    const last = readTeamMemoryLastProjection(this.host.settings.gbrainLastProjection);
    this.lastEl?.setText(last ? formatTeamMemoryLastProjection(last) : "");
  }

  /** The last output-folder check; `updateOutputStatus` refreshes it. */
  private outputCheck(): TeamMemoryOutputCheck {
    this.output ??= validateTeamMemoryOutputFolder(this.host.settings.gbrainOutputFolder ?? "", teamMemoryVaultBasePath(this.app));
    return this.output;
  }

  private updateOutputStatus(): void {
    this.output = null;
    if (!this.outputStatusEl) return;
    const raw = (this.host.settings.gbrainOutputFolder ?? "").trim();
    const check = this.outputCheck();
    this.updatePublicationControl(check);
    // The line shows the state only, so the row stays one line and the
    // field keeps its width. Where the folder really is shows at the field's end.
    let resolved = "";
    if (check.ok) {
      setInlineStatus(this.outputStatusEl, describeTeamMemoryOutputState(check.state));
      const shown = teamMemoryDisplayPath(check.path);
      // Only when it differs from what was typed: a symlink, `..` or /tmp, not a plain ~ path.
      if (shown !== raw.replace(/(.)[\\/]+$/, "$1")) resolved = shown;
    } else if (!raw && teamMemoryVaultBasePath(this.app)) {
      // A first run offers the example folder in one click, so the next step is a button, not a blank.
      setInlineStatus(this.outputStatusEl, "");
      const use = this.outputStatusEl.createEl("button", {
        cls: "molbio-team-memory-link molbio-team-memory-output-suggest", text: `Use ${TEAM_MEMORY_OUTPUT_EXAMPLE}`, attr: { type: "button" },
      });
      use.addEventListener("click", () => {
        const input = this.outputInputEl;
        if (!input || this.busy === "writing") return;
        input.value = TEAM_MEMORY_OUTPUT_EXAMPLE;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      });
    } else if (!raw) {
      setInlineStatus(this.outputStatusEl, check.message);
    } else {
      setInlineStatus(this.outputStatusEl, check.message, { error: true });
    }
    this.showResolvedOutput(resolved, check.ok ? check.path : "");
  }

  private showResolvedOutput(shown: string, full: string): void {
    const pathEl = this.outputPathEl;
    const input = this.outputInputEl;
    if (!pathEl || !input) return;
    const bdi = pathEl.querySelector("bdi");
    if (bdi) bdi.textContent = shown;
    pathEl.title = shown ? full : "";
    pathEl.style.display = shown ? "" : "none";
    input.setAttribute("aria-describedby", shown ? `${OUTPUT_STATUS_ID} ${OUTPUT_PATH_ID}` : OUTPUT_STATUS_ID);
  }

  private updateWriteButton(): void {
    if (this.refreshButton) this.refreshButton.disabled = this.busy !== null;
    if (this.assignButton) this.assignButton.disabled = this.busy !== null;
    this.writeButton?.setText(this.busy === "writing" ? "Writing…" : this.removalConfirmation
      ? `Remove ${this.removalConfirmation.count} ${this.removalConfirmation.count === 1 ? "page" : "pages"} and write` : "Write pages");
    const reason = this.writeBlockedReason();
    setButtonDisabledReason(this.writeButton, reason !== null, reason ?? "", this.writeReasonEl);
    this.renderWriteReason(reason);
    this.renderProjectCommand();
  }

  /**
   * The footer slot says why Write is blocked; otherwise it repeats the result
   * line, so progress and the result show at any scroll. It is not a live
   * region: the result line is the one that speaks. Progress and success keep
   * one line, cut if need be, with the full line as the hover label; a blocked
   * reason or an error wraps.
   */
  private renderWriteReason(reason: string | null): void {
    const hasPages = this.folderHasPages();
    this.connectLink?.toggleClass("molbio-team-memory-hidden", !hasPages);
    this.openLink?.toggleClass("molbio-team-memory-hidden", !hasPages);
    if (!this.writeReasonEl) return;
    const blocked = reason && this.busy === null && !this.resultNote?.publication ? reason : "";
    // With nothing blocked and no result, the slot says what Write pages would change.
    const idle = blocked || this.resultNote ? null : this.changesNote();
    const text = blocked || this.resultNote?.text || idle?.text || "";
    const el = this.writeReasonEl;
    el.empty();
    el.toggleClass("molbio-team-memory-hidden", !text);
    const error = !blocked && (this.resultNote ?? idle)?.error === true;
    this.writeReasonEl.toggleClass("is-error", error);
    const line = !!text && !blocked && !error && (!!this.resultNote || !!idle?.line);
    const removal = blocked ? undefined : this.resultNote?.removal;
    const parts = line ? this.resultNote?.parts : undefined;
    if (parts) {
      // A narrow footer wraps at spaces and then drops whole clauses, the folder first and the time next
      // (fitWriteReason), so no word is cut. Each clause is a span inside the three; the joined text is the same.
      const before = parts.head.replace(/ to $/, "");
      const headEl = el.createSpan({ text: before });
      if (before !== parts.head) headEl.createSpan({ text: " to ", attr: { "data-drop": "1" } });
      // Drawn as typed, with the home folder as ~; the hover label keeps the full path.
      el.createSpan({ cls: "molbio-team-memory-write-path", text: teamMemoryDisplayPath(parts.path), attr: { "data-drop": "1" } });
      const removedAt = parts.tail.indexOf(". Removed ");
      const tailEl = el.createSpan();
      tailEl.createSpan({ text: removedAt < 0 ? parts.tail.replace(/\.$/, "") : parts.tail.slice(0, removedAt), attr: { "data-drop": "2" } });
      tailEl.append(removedAt < 0 ? "." : parts.tail.slice(removedAt));
    } else if (line && idle?.line) {
      // The count of changed pages always shows; a narrow footer drops the breakdown clause by clause,
      // "unchanged" first and "removed" last, and never cuts one.
      el.createSpan({ text: idle.line.head });
      if (idle.line.cut) {
        const cutEl = el.createSpan({ cls: "molbio-team-memory-write-cut" });
        for (const { sep, label, rank } of teamMemoryChangeClauses(idle.line.cut)) {
          const clause = cutEl.createSpan({ attr: { "data-drop": String(rank) } });
          clause.createSpan({ text: sep, attr: { "data-sep": "" } });
          clause.append(label);
        }
      }
    } else if (removal) {
      el.createSpan({ text: removal.head });
      el.createSpan({ cls: "molbio-team-memory-removal-names", text: removal.cut });
    } else el.setText(text);
    el.toggleClass("is-removal", !!removal);
    el.toggleClass("is-line", line);
    if (line || removal || (text && el.scrollHeight > el.clientHeight + 1)) setTooltip(el, text);
    else el.removeAttribute("aria-label");
    this.fitWriteReason();
  }

  /**
   * The footer's result and change lines wrap at spaces, to the height of the buttons. A line that still
   * overflows loses whole clauses, the least important first ("unchanged", then the time, then the folder), so no word
   * is cut. The hover label keeps the full line. Measured in the live footer, so a resize runs it again.
   */
  private fitWriteReason(): void {
    const el = this.writeReasonEl;
    if (!el?.isConnected || !el.classList.contains("is-line")) return;
    const clauses = Array.from(el.querySelectorAll<HTMLElement>("[data-drop]"));
    for (const clause of clauses) clause.removeClass("molbio-team-memory-hidden");
    // The first clause left in the breakdown follows the colon; the rest follow a dot.
    const seps = () => {
      let first = true;
      for (const sep of Array.from(el.querySelectorAll<HTMLElement>("[data-sep]"))) {
        if (sep.parentElement?.classList.contains("molbio-team-memory-hidden")) continue;
        sep.textContent = first ? ": " : " · ";
        first = false;
      }
    };
    seps();
    const overflows = () => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
    // The lowest number goes first; clauses sharing a number (" to " and the folder) go together.
    for (const rank of [...new Set(clauses.map((clause) => Number(clause.dataset.drop)))].sort((a, b) => a - b)) {
      if (!overflows()) break;
      for (const clause of clauses) if (Number(clause.dataset.drop) === rank) clause.addClass("molbio-team-memory-hidden");
      seps();
    }
  }

  /** With no preview and nothing running: the step that brings one back. The footer and the page pane both say it. */
  private refreshReason(): string {
    return this.loadFailed && this.projectionScope !== "share" ? "Fix the problem, then refresh the preview."
      : this.projectionScope === "share" ? "Refresh Share and review again." : "Refresh the preview.";
  }

  private writeBlockedReason(): string | null {
    if (this.busy === "reading") return "Reading notes.";
    if (this.busy === "projecting") return "Preparing preview.";
    if (this.busy === "writing") return "Writing pages.";
    // Each reason names the next step.
    if (!this.preview) return this.refreshReason();
    if (this.preview.scopePaths?.length === 0) return "No notes match. Nothing to write.";
    if (this.idAssignments.length) return this.idAssignments.length === 1 ? "Assign the ID above first." : `Assign the ${this.idAssignments.length} IDs above first.`;
    const check = this.outputCheck();
    if (!check.ok) return "Choose a folder outside this vault.";
    if (this.profile === "knowledge" && !this.knowledgeConfirmed) return "Turn on Allow note bodies first.";
    return null;
  }

  private async writeProjection(): Promise<void> {
    if (this.writeBlockedReason() !== null || !this.preview) return;
    this.output = null;
    const check = this.outputCheck();
    if (!check.ok) return;
    const session = this.captureModalSession();
    const profile = this.profile;
    const reviewed = this.preview;
    const includeExports = this.includeExports;
    const includeInventoryHistory = this.includeInventoryHistory;
    const confirmedKey = this.resultNote?.removal ? this.removalConfirmation?.key : undefined;
    this.removalConfirmation = null;
    this.busy = "writing";
    this.updateWriteButton();
    this.setResult("Checking notes for changes…", false, true);
    try {
      // Write what the vault holds now, and only if it matches what the
      // researcher reviewed.
      const collection = await collectTeamMemoryRecords(teamMemorySourceFromApp(this.app));
      if (!this.isModalSessionCurrent(session)) return;
      const checkAbort = new AbortController();
      this.writeCheckAbort = checkAbort;
      const all = await projectTeamMemoryAsync(collection, { profile, includeExports, includeInventoryHistory, includeSequences: this.includeSequences }, { signal: checkAbort.signal });
      // Recompute the filtered scope from fresh records as well as checking page bytes.
      const comparison = this.projectionScope === "selected" && this.filter === "changed" ? this.compareWriteFolder() : undefined;
      const scopePaths = this.currentScopePaths(all, comparison);
      const fresh = scopePaths === undefined ? all
        : await projectTeamMemoryAsync(collection, { profile, includeExports, includeInventoryHistory, includeSequences: this.includeSequences, scopePaths, shareScope: this.projectionScope === "share" ? this.shareScope : undefined }, { signal: checkAbort.signal });
      this.writeCheckAbort = null;
      if (!this.isModalSessionCurrent(session)) return;
      if (fresh.fingerprint !== reviewed.fingerprint) {
        this.collection = collection;
        this.allPreview = all;
        this.preview = fresh;
        this.idAssignments = planTeamMemoryMissingIds(collection, fresh);
        this.removalConfirmation = null;
        this.renderSummary(comparison);
        this.setResult("Notes or scope changed since the preview. Review the updated pages, then write again.", true);
        return;
      }
      if (scopePaths?.length === 0) { this.setResult("No notes match. Nothing to write."); return; }
      if (planTeamMemoryMissingIds(collection, fresh).length) throw new Error("New records need IDs; refresh and review the ID assignments.");
      const plan = planProjectionWrite(check.path, fresh.projection);
      if (plan.stalePaths.length > 0) {
        const titles = new Map(all.rows.map((row) => [row.sourcePath, row.title]));
        const removal = teamMemoryRemovalWarning(check.path, plan.stalePaths, titles);
        if (removal) {
          const key = JSON.stringify([check.path, fresh.fingerprint, plan.previousGeneration, removal.paths.sort()]);
          if (confirmedKey !== key) {
            this.setTransientResult(removal.note.head + removal.note.cut, removal.note);
            if (this.writeReasonEl?.classList.contains("is-removal")) {
              this.removalConfirmation = { key, count: removal.paths.length };
            }
            return;
          }
        }
      }
      const current = await collectTeamMemoryRecords(teamMemorySourceFromApp(this.app));
      if (!this.isModalSessionCurrent(session)) return;
      if (teamMemoryCollectionSnapshot(current) !== teamMemoryCollectionSnapshot(collection)) {
        throw new Error("Sources changed during the write check; refresh and review again.");
      }
      const result = await writeTeamMemoryProjection(check.path, fresh.projection, (written, total) => {
        if (this.isModalSessionCurrent(session)) this.setResult(`Writing ${written} of ${total} pages…`, false, true);
      }, {expectedGeneration:plan.previousGeneration ?? undefined});
      const at = new Date().toISOString();
      this.host.settings.gbrainLastProjection = {
        at,
        pages: result.written,
        profile,
        output: result.output,
      };
      let statusSaved = true;
      try { await this.host.saveSettings(); }
      catch { statusSaved = false; }
      if (!this.isModalSessionCurrent(session)) return;
      if (statusSaved) {
        // The result line is a live region, so it is announced once. It carries
        // the count, folder and time, so the last-projection line hides.
        const parts = teamMemoryWriteParts(result, at, profile);
        this.setResult(parts.head + parts.path + parts.tail, false, true, parts);
      } else {
        this.setResult("Wrote the pages. Could not save the write status.", true, true);
      }
      this.renderLastProjection();
      if (this.connectEl) this.connectEl.open = true;
    } catch (error) {
      if (this.isModalSessionCurrent(session)) {
        const message = error instanceof Error ? error.message : String(error);
        const plain = teamMemoryPlainWriteError(message);
        if (plain || changedPages(this.changes)?.size) this.refreshPageChanges();
        if (plain) this.setTransientResult(plain);
        else this.setResult(`Could not write the pages. ${message}`, true);
      }
    } finally {
      this.writeCheckAbort = null;
      this.busy = null;
      if (this.isModalSessionCurrent(session)) {
        this.updateOutputStatus();
        this.refreshPageChanges();
        this.renderSetupSteps();
        this.updateWriteButton();
      }
    }
  }

  private setLoadStatus(message: string, error = false): void {
    this.loadFailed = error && !!message;
    if (!this.loadStatusEl) return;
    setInlineStatus(this.loadStatusEl, message, { error });
  }

  /**
   * A removal warning or an outside-edit refusal holds only until the preview, scope or folder changes;
   * then the footer's change line says what applies.
   */
  private setTransientResult(message: string, removal?: TeamMemoryNoteParts): void {
    this.setResult(message, true, false, undefined, removal);
    if (this.resultNote) this.resultNote.transient = true;
  }

  private clearTransientResult(): void {
    if (this.resultNote?.transient) this.setResult("");
  }

  /** `replacesLast` is true for write progress and success, which stand in for the last-projection line. */
  private setResult(message: string, error = false, replacesLast = false, parts?: WriteParts, removal?: TeamMemoryNoteParts): void {
    if (!this.resultEl) return;
    setInlineStatus(this.resultEl, message, { error });
    this.lastEl?.toggleClass("molbio-team-memory-hidden", replacesLast);
    this.resultNote = message ? { text: message, error, parts, removal } : null;
    this.renderWriteReason(this.writeBlockedReason());
  }

  // ── Connect to GBrain ───────────────────────────────────────────────────

  private renderConnectSection(parent: HTMLElement): void {
    const details = this.connectEl = parent.createEl("details", { cls: "molbio-team-memory-section molbio-team-memory-connect" });
    details.addEventListener("toggle", () => {
      if (details.open && this.contentEl.dataset.view === "options" && this.destination === "gbrain") this.refreshConnect();
    });
    details.createEl("summary", { cls: "molbio-team-memory-section-title", text: "Connect to GBrain" });
    const version = this.host.manifest?.version;
    const tag = version && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
    const repo = "https://github.com/jvogan/obsidian-molbio";
    const setup = details.createEl("p");
    setup.append("Optional local search requires GBrain and the ");
    setup.createEl("a", { text: "MolBio add-on", attr: {
      href: tag ? `${repo}/releases/download/${tag}/molbio-gbrain-${tag}.zip` : `${repo}/releases`, target: "_blank", rel: "noopener noreferrer",
    } });
    setup.append(". ");
    setup.createEl("a", { text: "Set up local search", attr: {
      href: `${repo}/blob/${tag ?? "main"}/addons/gbrain/README.md`, target: "_blank", rel: "noopener noreferrer",
    } });
    const note = details.createEl("ul", { cls: "molbio-team-memory-connect-note" });
    for (const line of [
      "Review the connection file and the pages before you run these.",
      "They use a separate local GBrain index with embeddings and model calls off.",
      "Other GBrain setups can send page text to model providers and charge you.",
    ]) note.createEl("li", { text: line });
    // Readiness at a glance, then the numbered commands. "Set" only: MolBio never reads these files
    // or runs the commands.
    const ready = details.createEl("ul", { cls: "molbio-team-memory-ready", attr: { "aria-label": "Before you run these" } });
    for (const id of ["pages", "addon", "connection"] as const) {
      const item = ready.createEl("li");
      item.createSpan({ cls: "molbio-team-memory-ready-mark", attr: { "aria-hidden": "true" } });
      item.createSpan({ cls: "molbio-sr-only molbio-team-memory-ready-state" });
      this.readyItems.set(id, item);
      if (id === "pages") this.readyPagesEl = item.createSpan({ cls: "molbio-team-memory-ready-pages" });
      else this.renderGBrainPathSetting(item, id);
    }
    // One numbered block holds every command, the schema pack first; each copies on its own, or all at once.
    this.stepsEl = details.createDiv({ cls: "molbio-team-memory-steps-wrap" });
  }

  private renderOtherTools(parent: HTMLElement): void {
    const details = this.otherToolsEl = parent.createEl("details", { cls: "molbio-team-memory-section molbio-team-memory-other-tools" });
    details.createEl("summary", { cls: "molbio-team-memory-section-title", text: "Use with other tools" });
    const list = details.createEl("ul", { cls: "molbio-team-memory-connect-note" });
    list.createEl("li", { text: "Open the folder as its own Obsidian vault." });
    list.createEl("li", { text: "Point your AI agent at the folder." });
    list.createEl("li", { text: "Sync the folder with a shared drive or Git." });
  }

  private renderStopSharing(parent: HTMLElement): void {
    const details = this.stopSharingEl = parent.createEl("details", { cls: "molbio-team-memory-section molbio-team-memory-stop molbio-team-memory-hidden" });
    details.createEl("summary", { cls: "molbio-team-memory-section-title", text: "Stop sharing…" });
    const body = details.createDiv();
    details.addEventListener("toggle", () => {
      body.empty();
      if (!details.open || this.contentEl.dataset.view !== "options") return;
      this.updateOutputStatus();
      if (details.open && details.dataset.folder) this.renderPublicationReview(body, details.dataset.folder);
    });
  }

  private updatePublicationControl(check: TeamMemoryOutputCheck): void {
    this.outputRevoked = false;
    this.publishedExample = undefined;
    const details = this.stopSharingEl;
    if (!details) return;
    let folder = "";
    if (check.ok && check.state === "projection") {
      try {
        const names = readdirSync(check.path);
        const hasManifest = names.includes(GBRAIN_PROJECTION_MANIFEST);
        const interrupted = names.some(isPublicationJournal);
        if (hasManifest || interrupted) folder = check.path;
        if (hasManifest) {
          const manifest = readProjectionManifest(confinedOutputPath(check.path, GBRAIN_PROJECTION_MANIFEST));
          this.outputRevoked = manifest.state === "revoked";
          if (this.outputRevoked && !interrupted) folder = "";
          const entry = manifest.entries?.[0];
          if (entry && !interrupted && !this.outputRevoked) {
            const path = confinedOutputPath(check.path, entry.relativePath);
            if (lstatSync(path).isFile()) {
              const page = readFileSync(path);
              if (createHash("sha256").update(page).digest("hex") === entry.sha256) {
                const title = parseSourceFrontmatter(page.toString("utf8")).frontmatter?.title;
                if (typeof title === "string") this.publishedExample = { profile: manifest.profile, title };
              }
            }
          }
        }
      } catch { /* Review can explain a publication that could not be read. */ }
    }
    if (!folder || teamInventoryAccessMode(this.app.vault) !== "single") folder = "";
    if (folder !== details.dataset.folder) {
      details.open = false;
      details.querySelector(":scope > div")?.empty();
      details.dataset.folder = folder;
    }
    details.toggleClass("molbio-team-memory-hidden", !folder);
  }

  private renderPublicationReview(body: HTMLElement, output: string): void {
    const review = reviewPublication(output);
    const { status, interrupted, folderId } = review;
    const manifest = status.manifest;
    const facts = body.createEl("dl", { cls: "molbio-team-memory-preview-facts" });
    for (const [label, value] of [
      ["Folder", output],
      ["Version", manifest?.generation],
      ["State", interrupted ? "Interrupted" : manifest?.state === "revoked" ? "Local pages removed" : status.publishReady ? "Ready" : "Needs attention"],
      ["Written", manifest?.generatedAt && new Date(manifest.generatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })],
      ["Pages", manifest?.entries?.length.toLocaleString()],
      ["Page removals", manifest?.tombstones?.length ? manifest.tombstones.length.toLocaleString() : undefined],
      ["Remote deletion", "Not verified"],
    ]) {
      if (value === undefined) continue;
      facts.createEl("dt", { text: label });
      facts.createEl("dd", { text: value });
    }
    if (interrupted && folderId) {
      const recover = body.createEl("button", { text: "Recover", attr: { type: "button" } });
      recover.addEventListener("click", () => {
        if (recover.isConnected) void this.changePublication(body, output, review, "recover");
      });
    } else if (status.publishReady && manifest?.generation && manifest.state !== "revoked" && folderId) {
      const label = body.createEl("label");
      const confirm = label.createEl("input", { attr: { type: "checkbox" } });
      label.createSpan({ text: "I reviewed this version. This removes the local pages. MolBio cannot confirm they are gone from remote copies, Git history or backups." });
      const revoke = body.createEl("button", { cls: "mod-warning", text: "Remove local pages", attr: { type: "button" } });
      revoke.disabled = true;
      confirm.addEventListener("change", () => { revoke.disabled = !confirm.checked; });
      revoke.addEventListener("click", () => {
        if (revoke.isConnected && confirm.checked) void this.changePublication(body, output, review, "revoke");
      });
    } else if (!status.publishReady) body.createDiv({ text: status.message });
  }

  private refreshPublication(body: HTMLElement, output: string): void {
    this.updateOutputStatus();
    this.refreshPageChanges();
    this.renderSetupSteps();
    body.empty();
    if (this.stopSharingEl?.open && this.stopSharingEl.dataset.folder === output) this.renderPublicationReview(body, output);
  }

  private setPublicationResult(message: string, error = false): void {
    this.setResult(message, error);
    if (this.resultNote) {
      this.resultNote.publication = true;
      this.resultNote.transient = true;
    }
  }

  private async changePublication(body: HTMLElement, output: string, reviewed: ReturnType<typeof reviewPublication>, action: "recover" | "revoke"): Promise<void> {
    if (this.busy || !this.stopSharingEl?.open || this.contentEl.dataset.view !== "options" || !body.isConnected) return;
    if (teamInventoryAccessMode(this.app.vault) !== "single") { this.updateOutputStatus(); return; }
    const check = validateTeamMemoryOutputFolder(this.host.settings.gbrainOutputFolder ?? "", teamMemoryVaultBasePath(this.app));
    const current = check.ok && check.path === output && check.state === "projection" ? reviewPublication(output) : null;
    const generation = reviewed.status.manifest?.generation;
    if (!current?.folderId || current.folderId !== reviewed.folderId || (action === "recover" ? !current.interrupted
      : current.interrupted || !current.status.publishReady || !generation || current.status.manifest?.generation !== generation
        || current.status.manifest?.receiptHash !== reviewed.status.manifest?.receiptHash)) {
      this.refreshPublication(body, output);
      this.setPublicationResult("The folder changed. Review its status again.", true);
      this.updateWriteButton();
      return;
    }
    const session = this.captureModalSession();
    const scrollTop = this.contentEl.scrollTop;
    // Measured before the result and the last-write line change anything above Stop sharing; measuring
    // in `finally` would come too late, because the line has already pushed it down and nothing is left to hold still.
    const kept = [this.stopSharingEl, this.otherToolsEl, this.cliEl, this.connectEl]
      .filter((el): el is HTMLElement => !!el && !el.classList.contains("molbio-team-memory-hidden"))
      .map(el => ({ el, top: el.getBoundingClientRect().top }));
    this.removalConfirmation = null;
    this.busy = "writing";
    body.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach(el => { el.disabled = true; });
    this.updateWriteButton();
    try {
      const recovery: unknown = action === "recover" ? await recoverProjection(output) : null;
      if (action === "revoke") await revokeProjection(output, { expectedGeneration: generation });
      const result = recovery && typeof recovery === "object" ? recovery : null;
      const manifest = result && "manifest" in result ? result.manifest : null;
      const revoked = action === "revoke" || (manifest && typeof manifest === "object" && "state" in manifest && manifest.state === "revoked");
      let message = revoked ? "Removed the local pages. MolBio cannot confirm they are gone elsewhere."
        : result && "recovered" in result && result.recovered === true ? "Write recovered. Review the pages before sharing." : "No write needed recovery.";
      let settingsFailed = false;
      if (revoked && readTeamMemoryLastProjection(this.host.settings.gbrainLastProjection)?.output === output) {
        delete this.host.settings.gbrainLastProjection;
        try { await this.host.saveSettings(); }
        catch {
          message += " Could not save the last-write status.";
          settingsFailed = true;
        }
      }
      if (this.isModalSessionCurrent(session)) {
        this.setPublicationResult(message, settingsFailed);
        this.renderLastProjection();
      }
    } catch (error) {
      if (this.isModalSessionCurrent(session)) {
        const prefix = action === "revoke" ? "Could not remove the local pages." : "Could not recover the interrupted write.";
        this.setPublicationResult(`${prefix} ${error instanceof Error ? error.message : String(error)}`, true);
      }
    } finally {
      this.busy = null;
      if (this.isModalSessionCurrent(session)) {
        // Stop sharing, or the fold above it once it closes, keeps its place, also when the command
        // line comes back above it a moment later.
        this.refreshPublication(body, output);
        this.updateWriteButton();
        await this.cliParity?.match;
        const anchor = kept.find(({ el }) => !el.classList.contains("molbio-team-memory-hidden"));
        if (anchor && this.isModalSessionCurrent(session) && this.contentEl.scrollTop === scrollTop) {
          this.keepStill(anchor.el, () => {}, anchor.top);
        }
      }
    }
  }

  private renderSetupSteps(): void {
    const host = this.stepsEl;
    if (!host) return;
    host.empty();
    // Commands are copyable only when they run as pasted; no placeholder ever reaches the clipboard. Their quoting is
    // POSIX, so on Windows they are shown as text with no copy button.
    const addon = this.setupPathChecks.get("addon");
    const connection = this.setupPathChecks.get("connection");
    const runnable = addon?.ok && connection?.ok ? { addonFolder: addon.path, connectionFile: connection.path } : null;
    const windows = globalThis.process?.platform === "win32";
    const copyable = !!runnable && !windows;
    const check = this.outputCheck();
    const exampleQuery = this.publishedExample?.profile === this.profile ? this.publishedExample.title : undefined;
    const steps = check.ok ? teamMemorySetupSteps(check.path, runnable, exampleQuery) : [];
    this.renderReadiness(check.ok ? check.path : null);
    const head = host.createDiv({ cls: "molbio-team-memory-steps-head" });
    head.createSpan({ text: "Run where GBrain is installed, after you write the pages." });
    // The hint holds Copy all's place in this row, so a path turning valid never moves the fields above.
    head.createSpan({ cls: "molbio-team-memory-runnable-hint", text: windows ? TEAM_MEMORY_WINDOWS_HINT : runnable ? "" : TEAM_MEMORY_RUNNABLE_HINT });
    if (copyable && steps.length > 0) {
      const copyAll = head.createEl("button", { cls: "molbio-team-memory-copy-all", text: "Copy all", attr: { type: "button" } });
      // Parse the entire paste before reading the answer. A subshell keeps exit and set -e local.
      const all = [
        "(", "set -e",
        "[ -t 0 ] || { echo 'Run these commands in an interactive terminal.' >&2; exit 1; }",
        teamMemorySchemaPackCommand(runnable),
        ...steps.flatMap((step) => step.id === "sync" ? [
          "printf '%s' 'Review the preview above. Type SYNC to index the approved pages: '",
          "IFS= read -r answer && [ \"$answer\" = SYNC ] || exit 1",
          step.shell,
        ] : [step.shell]),
        ")",
      ].join("\n");
      copyAll.addEventListener("click", () => void this.copy(all, "commands"));
    }
    const list = host.createEl("ol", { cls: "molbio-team-memory-steps" });
    const pack = list.createEl("li", { cls: "molbio-team-memory-schema-pack" });
    pack.createDiv({ cls: "molbio-team-memory-step-title", text: "Install the MolBio schema pack" });
    this.renderCommand(pack, teamMemorySchemaPackCommand(runnable), copyable ? "Copy schema pack command" : null);
    for (const step of steps) {
      const item = list.createEl("li", { cls: "molbio-team-memory-step" });
      item.toggleClass("is-provider", step.mayUseProviders);
      item.createDiv({ cls: "molbio-team-memory-step-title", text: step.title });
      this.renderCommand(item, step.shell, copyable ? `Copy command ${steps.indexOf(step) + 1}` : null);
    }
    if (!check.ok) {
      // The folder field is in Pages only.
      host.createEl("p", { cls: "molbio-team-memory-preview-empty", text: "Choose an output folder in Pages to see the rest." });
    }
    this.renderProjectCommand();
  }

  private refreshConnect(): void {
    this.clearCliParity();
    this.updateOutputStatus();
    this.checkSetupPath("addon");
    this.checkSetupPath("connection");
    this.renderSetupSteps();
    this.refreshPageChanges();
    this.updateWriteButton();
  }

  private clearCliParity(): void {
    this.cliParity?.abort.abort();
    this.cliParity = null;
  }

  /** Connect's checklist: pages in this folder, then each path set. Text changes only where the folder is named. */
  private renderReadiness(folder: string | null): void {
    const done = {
      pages: this.folderHasPages(),
      addon: this.setupPathChecks.get("addon")?.ok === true,
      connection: this.setupPathChecks.get("connection")?.ok === true,
    };
    for (const [id, item] of this.readyItems) {
      item.toggleClass("is-done", done[id]);
      const mark = item.querySelector<HTMLElement>(".molbio-team-memory-ready-mark");
      if (mark) setIcon(mark, done[id] ? "check-circle-2" : "circle");
      item.querySelector(".molbio-team-memory-ready-state")?.setText(done[id] ? "Done: " : "Not yet: ");
    }
    // A to-do until done, so the line never states what has not happened. One line in each state.
    const where = folder ? teamMemoryDisplayPath(folder) : "an output folder";
    // "done" is also true for a folder that holds only an interrupted write's journal; without a manifest no page is known.
    const check = this.outputCheck();
    const wrote = done.pages && check.ok && existsSync(join(check.path, GBRAIN_PROJECTION_MANIFEST));
    this.readyPagesEl?.setText(wrote ? `Pages written to ${where}` : done.pages ? `Team memory files in ${where}` : `Write pages to ${where}`);
  }

  private renderProjectCommand(): void {
    const render = ++this.cliRender;
    const host = this.cliEl;
    if (!host) return;
    const hide = () => {
      host.addClass("molbio-team-memory-hidden");
      host.empty();
      host.removeAttribute("inert");
    };
    if (this.contentEl.dataset.view !== "options") return hide();
    // Keep the existing command's space while the preview, write or parity check is pending.
    if (!host.classList.contains("molbio-team-memory-hidden")) host.toggleAttribute("inert", true);
    // Preview and write completion call updateWriteButton, which re-enters this check when idle.
    if (this.busy) return;
    const preview = this.preview;
    if (!preview || this.loadFailed || globalThis.process?.platform === "win32" || this.writeBlockedReason() !== null
      || this.projectionScope !== "all" || this.includeExports || this.includeInventoryHistory
      || (preview.profile === "knowledge" && this.includeSequences)) return hide();
    const output = this.outputCheck();
    const vault = teamMemoryVaultBasePath(this.app);
    const addon = this.setupPathChecks.get("addon");
    const addonInput = this.connectEl?.querySelector<HTMLInputElement>(".molbio-team-memory-addon-input");
    if (!output.ok || !vault || !isAbsolute(vault) || (addon?.ok === false && !addon.empty)) return hide();
    const paths = [vault, output.path, this.outputInputEl?.value, this.host.settings.gbrainOutputFolder,
      addonInput?.value, this.host.settings.gbrainAddonFolder, addon?.ok ? addon.path : undefined];
    if (paths.some((path) => path !== undefined && path !== path.trim())) return hide();
    if (this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER)) return hide();
    if (this.cliParity?.preview !== preview || this.cliParity.vault !== vault) {
      this.clearCliParity();
      const abort = new AbortController();
      const match = teamMemoryCliPagesMatch(vault, preview.projection, abort.signal).catch(() => false);
      this.cliParity = { preview, vault, abort, match };
    }
    void this.cliParity.match.then((matches) => {
      if (render !== this.cliRender) return;
      if (!matches) return hide();
      const args = ["node", addon?.ok ? join(addon.path, "bin", "molbio-gbrain.mjs") : "addons/gbrain/bin/molbio-gbrain.mjs",
        "project", "--vault", vault, "--output", output.path, "--profile", preview.profile];
      if (this.cliGeneration?.preview !== preview || this.cliGeneration.output !== output) {
        this.cliGeneration = { preview, output, value: this.projectCommandGeneration(vault, output.path, preview) };
      }
      const generation = this.cliGeneration.value;
      if (generation === undefined) return hide();
      if (generation !== null) args.push("--generation", generation);
      const shell = [...args, "--apply"].map(teamMemoryShellQuote).join(" ");
      host.empty();
      host.createDiv({ cls: "molbio-team-memory-step-title", text: "Write these pages from a script or agent" });
      this.renderCommand(host, shell, addon?.ok ? "Copy the command that writes these pages" : null);
      host.removeClass("molbio-team-memory-hidden");
      host.removeAttribute("inert");
    });
  }

  /** Recheck after the disk preview. An interrupted write can change the generation during recovery. */
  private projectCommandGeneration(vault: string, path: string, preview: TeamMemoryPreview): string | null | undefined {
    const current = validateTeamMemoryOutputFolder(this.host.settings.gbrainOutputFolder ?? "", vault);
    if (!current.ok || current.path !== path) return undefined;
    if (current.state !== "projection") return null;
    try {
      if (readdirSync(path).some(name => name === GBRAIN_PROJECTION_JOURNAL || name.startsWith(`${GBRAIN_PROJECTION_JOURNAL}.tmp-`))) return undefined;
      const generation = planProjectionWrite(path, preview.projection).previousGeneration;
      return typeof generation === "string" && generation && !generation.startsWith("--") ? generation : undefined;
    } catch {
      return undefined;
    }
  }

  private renderCommand(parent: HTMLElement, shell: string, copyLabel: string | null): void {
    const row = parent.createDiv({ cls: "molbio-team-memory-command" });
    // A word per span wraps whole, so a line never breaks inside a flag at its hyphen. Same text.
    const code = row.createEl("code");
    for (const part of shell.split(/(\s+)/)) if (/\s/.test(part)) code.append(part); else if (part) code.createSpan({ text: part });
    if (copyLabel === null) return;
    const button = row.createEl("button", {
      cls: "clickable-icon molbio-team-memory-copy",
      attr: { type: "button", "aria-label": copyLabel },
    });
    setIcon(button, "copy");
    setTooltip(button, "Copy");
    button.addEventListener("click", () => {
      if (!button.isConnected || button.closest("[inert]")) return;
      void this.copy(shell, "command").then((ok) => {
        // A check mark for a second says it worked, where the reader is looking.
        if (!ok || !button.isConnected) return;
        setIcon(button, "check");
        window.setTimeout(() => { if (button.isConnected) setIcon(button, "copy"); }, 1200);
      });
    });
  }

  private async copy(text: string, label: string): Promise<boolean> {
    if (!navigator.clipboard?.writeText) {
      notify.copyFailed("no-api");
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      notify.copied(label);
      return true;
    } catch {
      notify.copyFailed();
      return false;
    }
  }

  // ── Footer, loading, and settings ───────────────────────────────────────

  private renderFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "modal-button-container molbio-team-memory-footer" });
    this.writeReasonEl = footer.createDiv({ cls: "molbio-disabled-reason molbio-team-memory-write-reason" });
    // A new footer width fits the line again.
    if (typeof ResizeObserver !== "undefined") {
      this.reasonObserver = new ResizeObserver(() => this.fitWriteReason());
      this.reasonObserver.observe(this.writeReasonEl);
    }
    this.connectLink = footer.createEl("button", {
      cls: "molbio-team-memory-link molbio-team-memory-connect-link", text: "Connect to GBrain", attr: { type: "button" },
    });
    this.connectLink.addEventListener("click", () => this.showConnect());
    // Once the folder holds MolBio pages, a quiet link opens it in the file manager. It follows Connect,
    // whose place Options keeps blank, so that gap sits beside the note and not between this link and Close.
    this.openLink = footer.createEl("button", {
      cls: "molbio-team-memory-link molbio-team-memory-open-link", text: "Open folder", attr: { type: "button" },
    });
    this.openLink.addEventListener("click", () => void this.openFolder());
    footer.createEl("button", { text: "Close", attr: { type: "button" } })
      .addEventListener("click", () => this.close());
    this.refreshButton = footer.createEl("button", { text: "Refresh preview", attr: { type: "button" } });
    this.refreshButton.addEventListener("click", () => void this.loadPreview());
    // "Write pages", as the command names it; "projection" was the add-on's word, not the reader's.
    this.writeButton = footer.createEl("button", { text: "Write pages", cls: "mod-cta", attr: { type: "button" } });
    this.writeButton.addEventListener("click", () => void this.writeProjection());
    this.dockFooterToFrame(footer);
  }

  /** Open the output folder with Electron's shell; a failure is a notice, never an error in the dialog. */
  private async openFolder(): Promise<void> {
    const check = this.outputCheck();
    if (!check.ok) return;
    if (!isTeamMemoryOutputDirectory(check.path)) {
      notify.warn("Could not open the folder. Choose an existing folder");
      return;
    }
    const shell = electronShell();
    if (typeof shell?.openPath !== "function") {
      notify.warn("Could not open the folder. Open it from your file manager");
      return;
    }
    try {
      // openPath resolves to an error message, or "" when the folder opened.
      const failure = await shell.openPath(check.path);
      if (failure) notify.warn(`Could not open the folder: ${failure}`);
    } catch (error) {
      notify.warn(`Could not open the folder: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async loadPreview(afterShareChange = false): Promise<void> {
    if (this.busy) return;
    this.clearTransientResult();
    const session = this.captureModalSession();
    this.busy = "reading";
    this.clearCliParity();
    this.updateOutputStatus();
    this.checkSetupPath("addon");
    this.checkSetupPath("connection");
    this.renderSetupSteps();
    this.updateWriteButton();
    this.setLoadStatus("Reading notes…");
    // An empty pane says the read has started; a shown page stays put.
    if (!this.preview) this.renderPreview();
    try {
      const collection = await collectTeamMemoryRecords(teamMemorySourceFromApp(this.app), (read, total) => {
        if (this.isModalSessionCurrent(session)) this.setLoadStatus(`Reading ${read} of ${total} notes…`);
      });
      if (!this.isModalSessionCurrent(session)) return;
      this.collection = collection;
      this.busy = null;
      void this.reproject(afterShareChange);
    } catch (error) {
      if (this.isModalSessionCurrent(session)) {
        this.setLoadStatus(`Could not read the vault. ${error instanceof Error ? error.message : String(error)}`, true);
      }
    } finally {
      if (this.busy === "reading") this.busy = null;
      if (this.isModalSessionCurrent(session)) {
        this.updateWriteButton();
        // A failed read leaves no preview: the pane names the next step, as the footer does.
        if (!this.preview && this.busy === null) this.renderPreview();
      }
    }
  }

  private previewRow(path: string | null): TeamMemoryRow | undefined {
    return this.preview?.rows.find(row => row.sourcePath === path)
      ?? (path && this.retainedLeftOut.has(path)
        ? this.allPreview?.rows.find(row => row.sourcePath === path && row.status === "private") : undefined);
  }

  private async reproject(afterShareChange = false): Promise<void> {
    if (!afterShareChange) this.retainedLeftOut.clear();
    this.removalConfirmation = null;
    this.clearTransientResult();
    // A new preview returns the footer from "Wrote N pages" to the line saying what the next write changes,
    // as a profile change does. A failed write's line stays.
    if (this.resultNote?.parts) this.resultNote = null;
    this.previewAbort?.abort();
    this.clearCliParity();
    if (!this.collection) {
      this.renderSummary();
      return;
    }
    const abort = new AbortController();
    this.previewAbort = abort;
    const session = this.captureModalSession();
    this.preview = null;
    this.idAssignments = [];
    this.busy = "projecting";
    this.renderSummary();
    this.setLoadStatus("Preparing preview…");
    this.updateWriteButton();
    try {
      // A superseded read can finish after a newer preview or after the modal closes.
      // Keep both projections and the ID plan tied to one collection until they are ready.
      const collection = this.projectionScope === "share"
        ? await collectTeamMemoryRecords(teamMemorySourceFromApp(this.app)) : this.collection;
      if (abort.signal.aborted || !this.isModalSessionCurrent(session)) return;
      const all = await projectTeamMemoryAsync(collection,
        { profile: this.profile, includeExports: this.includeExports, includeInventoryHistory: this.includeInventoryHistory, includeSequences: this.includeSequences }, {
          signal: abort.signal,
          onProgress: (completed, total) => {
            if (!abort.signal.aborted && this.isModalSessionCurrent(session)) {
              this.setLoadStatus(`Preparing preview ${Math.min(completed, total)} of ${total} steps…`);
            }
          },
        });
      if (abort.signal.aborted || !this.isModalSessionCurrent(session)) return;
      const comparison = this.projectionScope === "selected" && this.filter === "changed" ? this.compareWriteFolder() : undefined;
      const scopePaths = this.currentScopePaths(all, comparison);
      const preview = scopePaths === undefined ? all : await projectTeamMemoryAsync(collection,
        { profile: this.profile, includeExports: this.includeExports, includeInventoryHistory: this.includeInventoryHistory, includeSequences: this.includeSequences, scopePaths, shareScope: this.projectionScope === "share" ? this.shareScope : undefined }, { signal: abort.signal });
      if (abort.signal.aborted || !this.isModalSessionCurrent(session)) return;
      const assignments = planTeamMemoryMissingIds(collection, preview);
      this.collection = collection;
      this.allPreview = all;
      this.preview = preview;
      this.previewDropped = false;
      this.idAssignments = assignments;
      if (this.selectedPath && !this.previewRow(this.selectedPath)) this.selectedPath = null;
      this.renderSummary(comparison);
      this.setLoadStatus("");
      if (/^IDs assigned; (refresh Share and review again|refresh the preview) before writing\.(?![\s\S])/.test(this.resultEl?.textContent ?? "")) this.setResult("");
    } catch (error) {
      if (!abort.signal.aborted && this.isModalSessionCurrent(session)) {
        this.setLoadStatus(`Could not prepare preview. ${error instanceof Error ? error.message : String(error)}`, true);
      }
    } finally {
      if (this.previewAbort === abort) {
        this.previewAbort = null;
        this.busy = null;
        // A preview that failed clears the dimmed last view, so the table and counts do not stand for it.
        if (this.isModalSessionCurrent(session)) {
          if (!this.preview) this.renderSummary();
          else this.updateWriteButton();
        }
      }
    }
  }

  private scheduleSettingsSave(delay: number): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.host.saveSettings().catch((error) => notify.error("Save team memory preferences", error));
    }, delay);
  }

  private flushSettingsSave(): void {
    if (this.saveTimer === null) return;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    void this.host.saveSettings().catch((error) => notify.error("Save team memory preferences", error));
  }
}
