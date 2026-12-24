import { writeWithPrivateOwnership, prepareStandaloneExport, copyStandaloneExport, StandaloneExportCancelled, type StandaloneExportPrivacy } from "../standalone-export-privacy";
import { MULTIPART_TRANSFORM_REFUSAL } from "../plasmid/multipart-guard";
/**
 * digest-modal.ts — Restriction digest simulator modal.
 *
 * Opens when the user runs `MolBio: Simulate restriction digest of current
 * plasmid`. The modal shows a chip picker for selecting enzymes from
 * COMMON_ENZYMES, a live gel visualization (log-scale), and a fragment table
 * with copy-sequence and translate actions.
 *
 * Layout (top to bottom):
 *   1. Title bar — "Restriction digest — {plasmid.name}"
 *   2. Enzyme picker — chip grid with quick-select buttons
 *   3. Summary line — selected enzymes, cuts, fragments
 *   4. Gel visualization — SVG with log-scale lanes + 1 kb ladder
 *   5. Fragment table — sorted by length desc, copy / translate actions
 *   6. Footer — Close + Copy all as FASTA
 */

import { App, Menu, TFile, setIcon } from "obsidian";
import {
  ALL_ENZYMES,
  COMMON_ENZYMES,
  findRestrictionSites,
  findRestrictionSitesAsync,
  enzymeIsActiveForMethylationContext,
  type DnaMethylationContext,
  type Enzyme,
  type RestrictionSite,
  annotateRestrictionMethylation,
  groupRestrictionMethylationNotes,
} from "../plasmid/restrict";
import { digestFragmentFeatureSummary, digestWarningText, HOST_METHYLATION_PRESETS, hostMethylationPreset, digestMethylationOptions, restrictionCutGeometry, restrictionCutId, simulateDigest, simulateDigestFromRestrictionSites, simulateDigestFromRestrictionSitesSteps, uncertainRestrictionSites, type DigestEndDetail, type DigestFragment, type RestrictionCutGeometry } from "../plasmid/digest";
import type { Plasmid } from "../plasmid/types";
import { formatBp } from "../plasmid/format-range";
import {
  assessDigestLigationPair,
  assessDigestReleaseCandidates,
  digestFragmentKey,
  savedDigestFragmentRecord,
  type DigestReleaseCandidateAssessment,
} from "../plasmid/digest-handoff";
import { clipPlasmidFeaturesToDigestFragment } from "../plasmid/fragment-features";
import { translate } from "../plasmid/bio";
import { BioResultModal } from "./bio-result-modal";
import { logActivity } from "./activity-log";
import { assessResultSourceRevision, captureResultSourceRevision, resultSourceObservationKey, type ResultSourceRevision } from "../result-source-revision";
import { readResultSourceObservations } from "./result-source-check";
import type { LigationModalOptions, PreloadedFragment } from "./ligation-modal";
import { goldenGateDigestInsert, openGoldenGateInsert, rememberDigestForLigation } from "./ligation-preload";
import {
  MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT,
  MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT,
  MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT,
  type DigestSavedEnzymeSetsChange,
  type DigestSavedEnzymeSetsChangeReason,
  type DigestSelectedEnzymesChange,
  type DigestSelectedEnzymesChangeReason,
} from "./digest-events";
export {
  MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT,
  MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT,
  MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT,
  type DigestSavedEnzymeSetsChange,
  type DigestSavedEnzymeSetsChangeReason,
  type DigestSelectedEnzymesChange,
  type DigestSelectedEnzymesChangeReason,
} from "./digest-events";
import { getMolBioPlugin } from "../plugin-id";
import { clearObsidianTooltips, setupRovingListboxNavigation, setButtonDisabledReason } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { anchorModalTop } from "./modal-layout-stability";
import { compactDisplayName, configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, sanitizeVaultSegment } from "../vault-names";
import { outputIdentityName } from "../vault-names";
import { CreatedOutputPartialCommitError } from "../vault-created-output";
import { generatedFolder } from "../molbio-folders";
import { buildCloningProductNote, cloningProductNamingOptions, openCloningProduct } from "./native-cloning-save";
import { applyCloningNoteMetadataUpdates } from "../cloning-note-metadata";
import { captureVaultPlasmidSource, createGeneratedOutputFile, type VaultPlasmidSourceSnapshot } from "./cloning-workflow-safety";
import { escapeDelimitedField, neutralizeSpreadsheetFormula } from "../plasmid/feature-table-csv";
import { notify } from "../util/notify";
import { plural } from "../util/i18n";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { renderModalFooter } from "./modal-footer-actions";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { confirmDialog, promptDialog, withBusyButton } from "./modal-utils";
import { renderRestrictionCutSchematic } from "./restriction-cut-schematic";
import { type DigestGelDisplayBandLayout } from "../plasmid/digest-gel-layout";
import { buildDigestGelExportSvg, DIGEST_GEL_CAPTION, DIGEST_GEL_EXPORT_COLORS } from "../plasmid/digest-gel-export";
import { DIGEST_GEL_PREVIEW_WELL, fitDigestGelPreview } from "../plasmid/digest-gel-preview-fit";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { buildDigestExportReportNote, digestResultKey, digestSmallFragmentWarning, type DigestReportArtifact } from "../plasmid/digest-report";
import { digestMigrationY, positionDigestBands, replaceDigestLadder, setDigestLadderLabelHidden, GEL_LADDERS, AGAROSE_RANGES, digestResultFileStem, captureDigestOutput, createDigestResult, prepareDigestReportPrivacy, prepareDigestResultGel, rasterizeDigestGelSvg } from "./digest-result-save";
import { sha256HexFromBytes } from "../notebook-checksum";
import { readMolBioFrontmatterFromSource } from "../vault-metadata";
import {
  customRestrictionDefinitionToEnzyme,
  mergeRestrictionEnzymes,
  normalizeCustomRestrictionEnzymeDefinition,
  restrictionEnzymeNameResolver,
  sanitizeCustomRestrictionEnzymes,
  type CustomRestrictionEnzymeDefinition,
  type RestrictionEnzymeNameResolver,
} from "../plasmid/custom-restriction-enzymes";
import {
  deleteSavedEnzymeSet,
  inspectSavedEnzymeSets,
  normalizeSavedEnzymeSetName,
  sanitizeSavedEnzymeSets,
  upsertSavedEnzymeSet,
  type SavedRestrictionEnzymeSet,
} from "../plasmid/saved-enzyme-sets";

type DigestPluginLike = {
  settings?: {
    defaultHostMethylation?: string;
    savedEnzymeSets?: Array<{ name: string; enzymes: string[] }>;
    customRestrictionEnzymes?: CustomRestrictionEnzymeDefinition[];
  };
  saveSettings?: () => Promise<void>;
  updateSettingsCollections?: (changes: DigestLibraryChanges) => Promise<void>;
};

type DigestLibraryChanges = Pick<NonNullable<DigestPluginLike["settings"]>, "savedEnzymeSets" | "customRestrictionEnzymes">;

async function saveDigestLibraryChanges(plugin: DigestPluginLike, changes: DigestLibraryChanges): Promise<void> {
  if (plugin.updateSettingsCollections) return plugin.updateSettingsCollections(changes);
  const settings = plugin.settings;
  if (!settings || !plugin.saveSettings) throw new Error("MolBio settings are unavailable.");
  const previous = { customRestrictionEnzymes: settings.customRestrictionEnzymes, savedEnzymeSets: settings.savedEnzymeSets };
  Object.assign(settings, changes);
  try {
    await plugin.saveSettings();
  } catch (error) {
    // Another editor may already have replaced either array while this save was in flight.
    for (const key of ["customRestrictionEnzymes", "savedEnzymeSets"] as const) {
      if (key in changes && settings[key] === changes[key]) {
        if (previous[key] === undefined) delete settings[key];
        else Object.assign(settings, { [key]: previous[key] });
      }
    }
    throw error;
  }
}

function bindLibraryAction(button: HTMLButtonElement, label: string, action: () => void | Promise<void>): void {
  const run = async () => {
    if (button.disabled) return;
    button.disabled = true;
    try { await action(); }
    catch (error) { notify.error(label, error); }
    finally { button.disabled = false; }
  };
  button.addEventListener("click", () => { void run(); });
}

const DIGEST_LIGATE_NEEDS_TWO = "Select a digest fragment to ligate.";
/** The footer's reason while Ligate waits for roles: the roles are set in the Ligation review row above. */
const DIGEST_LIGATE_NEEDS_ROLES = "Choose a backbone or insert in Ligation review.";
/** The digest dialog's height (px) with its result disclosures closed; each open one grows it up to the frame's 780 px. */
const DIGEST_REST_HEIGHT = 680;
/** The frame's ceiling (the `maxH` the dialog opens with). */
const DIGEST_MAX_HEIGHT = 780;
/** Under this frame width (px) the picker and the results stack in one column, which is taller than 680 px. */
const DIGEST_TWO_COLUMN_WIDTH = 920;
type DigestLigatePair = { backbone?: { fragment: DigestFragment; index: number }; insert?: { fragment: DigestFragment; index: number } };

/**
 * The preview's band brightness, from the band's DNA amount: 0.40 for the faintest trace, 0.94 for the most DNA,
 * linear between, so the smallest band reads 3:1 against the gel. It starts from amounts, not from the layout's
 * rounded opacities, and keeps every digit, so two bands of different amounts never come out equal.
 * The exported gel keeps the layout's values.
 */
function digestGelPreviewBandOpacity(mass: number, maximumMass: number): number {
  return 0.94 - 0.54 * (1 - Math.min(1, mass / Math.max(1, maximumMass)));
}

// Standard MCS enzymes for the "Select visible MCS cutters" quick-select.
const MCS_ENZYMES = new Set([
  "EcoRI", "SacI", "KpnI", "SmaI", "BamHI",
  "XbaI", "SalI", "PstI", "SphI", "HindIII",
]);

let digestControlId = 0;

type DigestCutLocation = {
  site: RestrictionSite;
  geometry: RestrictionCutGeometry;
  id: string;
  preselected: boolean;
};

type DigestSiteSnapshot = {
  sourceSnapshot?: VaultPlasmidSourceSnapshot;
  siteCount: Map<string, number>;
  siteCache: Map<string, RestrictionSite[]>;
  /** Sites an ambiguous base may or may not complete; not in siteCount. */
  uncertainCount?: Map<string, number>;
  /** Sites a declared host's methylation blocks: the digest cuts none, so siteCount leaves them out. */
  blockedCount?: Map<string, number>;
  methylationContext: DnaMethylationContext;
};

/** The digest makes no cut at a site that a declared host's methylation blocks (digest.ts, substrate mode). */
function isMethylationBlockedSite(site: RestrictionSite, mode: "sequence-only" | "substrate"): boolean {
  return mode === "substrate" && site.methylationWarnings?.some((warning) => warning.status === "blocked") === true;
}

/**
 * The status line's methylation in the dialog's words. The engine's label ("Ignores methylation",
 * "Substrate digest · host: …") stays as it is in the saved result, the report and the gel caption.
 */
function digestMethylationStatus(options: { methylationContext: DnaMethylationContext; hostMethylation?: { dam?: boolean; dcm?: boolean } }): string {
  const { hostMethylation: host, methylationMode } = digestMethylationOptions(options);
  if (methylationMode === "sequence-only") return "Host methylation not set";
  const systems = [host.dam ? "dam" : "", host.dcm ? "dcm" : ""].filter(Boolean).join(" + ");
  return `Host methylation: ${systems || (host.dam === false && host.dcm === false ? "none"
    : host.dam === false ? "no dam, dcm not set" : host.dcm === false ? "no dcm, dam not set" : "not set")}`;
}

/** Methylation notes past this many fold into one line, so they cannot push the gel out of a narrow pane. */
const DIGEST_METHYLATION_NOTE_LIMIT = 3;

/** One closed line for all the methylation notes of a digest with many enzymes. */
function createMethylationNoteGroup(summary: HTMLElement, notes: ReturnType<typeof groupRestrictionMethylationNotes>): HTMLElement {
  const grouped = notes.filter((note) => note.sites);
  const enzymes = new Set(grouped.map((note) => /^(.*?) at \d/.exec(note.sites![0].message)?.[1] ?? note.message));
  const possible = grouped.filter((note) => note.message.includes(" may block ")).length;
  const lead = possible === 0 ? "have blocked sites" : possible === grouped.length ? "may have blocked sites" : "have blocked or possibly blocked sites";
  const group = summary.createEl("details", {
    cls: "molbio-export-warning molbio-export-warning--warning molbio-digest-methylation-note molbio-digest-methylation-group",
  });
  group.createEl("summary", { text: `${enzymes.size} enzymes ${lead}.` });
  return group;
}

/** The chip's count line: cut sites first, then any a declared host blocks. */
function digestChipCountText(count: number, uncertain: number, blocked: number): string {
  const sites = uncertain
    ? `${count ? `${count + uncertain} sites, ` : ""}${uncertain} uncertain${count ? "" : ` site${uncertain === 1 ? "" : "s"}`}`
    : count === 0 ? "0 sites" : count === 1 ? "1 site" : `${count} sites`;
  return blocked ? `${sites}, ${blocked} blocked` : sites;
}

/** A save/export owns its inputs before the first await; UI refreshes cannot mutate them. */
type DigestSaveSnapshot = Readonly<{
  key: string;
  ladder?: keyof typeof GEL_LADDERS;
  agarose?: keyof typeof AGAROSE_RANGES;
  sourceName: string;
  sourceTopology: Plasmid["topology"];
  sourceLength: number;
  sourceRevision: ResultSourceRevision;
  methylationContext: DnaMethylationContext;
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  enzymes: readonly (Enzyme & { siteCount: number })[];
  digest: ReturnType<typeof simulateDigest>;
}>;

function digestOutputRollback(app: App, file: TFile, path: string, expected: string | ArrayBuffer): () => Promise<void> {
  const output = captureDigestOutput(app, file, path, expected);
  return async () => {
    if (!await output.rollback()) notify.warn(`Could not safely remove "${file.path || path}". Check the file before saving again.`);
  };
}

/** Only detached, JSON-like digest inputs/results enter this immutable snapshot. */
function freezeDigestSnapshot<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeDigestSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

type DigestCatalogRefreshOptions = {
  rollbackMethylationContext?: DnaMethylationContext;
};

function nextDigestControlId(prefix: string): string {
  digestControlId += 1;
  return `molbio-digest-${prefix}-${digestControlId}`;
}

function createDigestToolbarButton(parent: HTMLElement, label: string, icon?: string, extraClass = ""): HTMLButtonElement {
  const cls = ["molbio-digest-toolbar-btn", extraClass].filter(Boolean).join(" ");
  const btn = parent.createEl("button", {
    cls,
    attr: {
      type: "button",
      "data-action-label": label,
    },
  });
  if (icon) {
    const iconEl = btn.createSpan({ cls: "molbio-digest-button-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, icon);
  }
  btn.createSpan({ cls: "molbio-digest-button-label", text: label });
  return btn;
}

function setDigestButtonActionContext(btn: HTMLButtonElement, actionLabel: string, hiddenContext?: string): void {
  btn.setAttribute("data-action-label", actionLabel);
  btn.querySelectorAll(".molbio-digest-button-context").forEach((el) => el.remove());
  const context = hiddenContext?.trim();
  if (context) {
    btn.createSpan({ cls: "molbio-sr-only molbio-digest-button-context", text: ` ${context}` });
  }
}

function createDigestRowActionButton(
  parent: HTMLElement,
  label: string,
  cls: string,
  ariaLabel: string,
  icon: string,
): HTMLButtonElement {
  const btn = parent.createEl("button", {
    cls,
    attr: {
      type: "button",
      "aria-label": ariaLabel,
    },
  });
  btn.dataset.icon = icon;
  const iconEl = btn.createSpan({ cls: "molbio-digest-action-icon", attr: { "aria-hidden": "true" } });
  setIcon(iconEl, icon);
  btn.createSpan({ cls: "molbio-digest-action-label", text: label });
  return btn;
}

function canonicalDigestEnzymeNames(
  names: readonly string[],
  resolveEnzyme: RestrictionEnzymeNameResolver = restrictionEnzymeNameResolver(),
): string[] {
  return resolveDigestEnzymeNames(names, resolveEnzyme).names;
}

function resolveDigestEnzymeNames(
  names: readonly string[],
  resolveEnzyme: RestrictionEnzymeNameResolver = restrictionEnzymeNameResolver(),
): { names: string[]; unknownNames: string[] } {
  const unique = new Set<string>();
  const unknownNames: string[] = [];
  const seenUnknown = new Set<string>();
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const enzyme = resolveEnzyme(trimmed);
    if (!enzyme) {
      const key = trimmed.toLowerCase();
      if (!seenUnknown.has(key)) {
        seenUnknown.add(key);
        unknownNames.push(trimmed);
      }
      continue;
    }
    unique.add(enzyme.name);
  }
  return {
    names: [...unique].sort((a, b) => a.localeCompare(b)),
    unknownNames,
  };
}

function digestEndDetailOptions(detail: DigestEndDetail | null): DigestEndDetail[] {
  if (!detail) return [];
  return detail.coincidentDetails?.length ? detail.coincidentDetails : [detail];
}

function formatSingleDigestEndType(detail: DigestEndDetail): string {
  if (!detail) return "natural end";
  if (detail.overhangKind === "blunt" || detail.overhangLength === 0) return "blunt";
  const side = detail.overhangKind === "5prime" ? "5' sticky" : "3' sticky";
  const prefix = detail.typeIIs ? "Type IIS " : "";
  return `${prefix}${detail.overhangLength} bp ${side}`;
}

function digestEndVisualKind(detail: DigestEndDetail | null): string {
  const options = digestEndDetailOptions(detail);
  if (options.length === 0) return "natural";
  const kinds = new Set(options.map((option) => option.overhangKind));
  return kinds.size === 1 ? options[0].overhangKind : "mixed";
}

function formatDigestEndType(detail: DigestEndDetail | null): string {
  const options = digestEndDetailOptions(detail);
  if (options.length === 0) return "natural end";
  if (options.length === 1) return formatSingleDigestEndType(options[0]);
  const uniqueTypes = [...new Set(options.map(formatSingleDigestEndType))];
  return uniqueTypes.length === 1
    ? `${options.length} enzymes · ${uniqueTypes[0]}`
    : `${options.length} cut chemistries`;
}

function formatDigestEndAccessibilityLabel(detail: DigestEndDetail | null, fallbackEnzyme: string | null): string {
  if (!detail) return fallbackEnzyme ? `${fallbackEnzyme}; cut chemistry unavailable` : "Natural molecule end";
  const options = digestEndDetailOptions(detail);
  if (options.length > 1) {
    const summaries = options.map((option) => {
      const type = formatSingleDigestEndType(option);
      const classSummary = option.typeIIs ? "; cuts outside recognition motif" : "";
      const nickSummary = option.overhangKind === "blunt" || option.overhangLength === 0
        ? `top and bottom nick after bp ${option.topCutPosition}`
        : `top nick after bp ${option.topCutPosition}; bottom nick after bp ${option.bottomCutPosition}; overhang span ${option.overhangStartPosition}..${option.overhangEndPosition}`;
      return `${option.enzyme} (${option.recognition}); ${type}${classSummary}; ${nickSummary}`;
    });
    return `${options.length} coincident cut chemistries at this fragment boundary: ${summaries.join(" | ")}`;
  }
  const type = formatSingleDigestEndType(detail);
  const classSummary = detail.typeIIs ? "; cuts outside recognition motif" : "";
  const nickSummary = detail.overhangKind === "blunt" || detail.overhangLength === 0
    ? `top and bottom nick after bp ${detail.topCutPosition}`
    : `top nick after bp ${detail.topCutPosition}; bottom nick after bp ${detail.bottomCutPosition}; overhang span ${detail.overhangStartPosition}..${detail.overhangEndPosition}`;
  return `${detail.enzyme} (${detail.recognition}); ${type}${classSummary}; ${nickSummary}`;
}

function appendDigestEndSrLabel(cell: HTMLElement, label: string): void {
  cell.removeAttribute("aria-label");
  cell.removeAttribute("title");
  cell.createSpan({
    cls: "molbio-sr-only molbio-digest-end-sr-label",
    text: label,
  });
}

function formatDigestHumanList(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

function formatDigestGelDisplayBandAccessibilityLabel(
  band: DigestGelDisplayBandLayout,
  fragments: readonly DigestFragment[],
): string {
  const lengthParts = band.lengths.map((entry) => {
    const length = `${entry.length.toLocaleString()} bp`;
    return entry.count > 1 ? `${length} ×${entry.count}` : length;
  });
  if (band.count > 1) {
    return `${band.count} close fragments: ${formatDigestHumanList(lengthParts)}. Combined gel band label: ${band.text}.`;
  }

  const fragment = fragments[band.sourceIndexes[0]];
  if (!fragment) return `${band.text} fragment`;
  return [
    `${formatBp(fragment.length)} bp`,
    `Position: ${formatBp(fragment.start)}..${formatBp(fragment.end)}`,
    `5' end: ${formatDigestEndAccessibilityLabel(fragment.endDetails.fivePrime, fragment.endEnzymes.fivePrime)}`,
    `3' end: ${formatDigestEndAccessibilityLabel(fragment.endDetails.threePrime, fragment.endEnzymes.threePrime)}`,
  ].join(", ");
}

interface DigestGelHoverCard {
  title: string;
  lines: string[];
}

function digestEndHoverSummary(detail: DigestEndDetail | null, fallbackEnzyme: string | null): string {
  const options = digestEndDetailOptions(detail);
  if (options.length === 0) return fallbackEnzyme ?? "molecule end";
  const enzymes = [...new Set(options.map((option) => option.enzyme))].join(" / ");
  return `${enzymes} \u00b7 ${formatDigestEndType(detail)}`;
}

/** Short band details for the gel hover card; the full sentence stays the accessible name. */
function digestGelBandHoverCard(
  band: DigestGelDisplayBandLayout,
  fragments: readonly DigestFragment[],
): DigestGelHoverCard {
  if (band.count > 1) {
    const lengths = band.lengths.map((entry) => {
      const length = `${entry.length.toLocaleString()} bp`;
      return entry.count > 1 ? `${length} \u00d7${entry.count}` : length;
    });
    return {
      title: `${band.count} close fragments`,
      lines: [formatDigestHumanList(lengths), "These run together as one band."],
    };
  }
  const index = band.sourceIndexes[0];
  const fragment = fragments[index];
  if (!fragment) return { title: band.text, lines: [] };
  return {
    title: `Fragment ${index + 1} \u00b7 ${formatBp(fragment.length)} bp`,
    lines: [
      `${formatBp(fragment.start)}..${formatBp(fragment.end)}`,
      `5' end: ${digestEndHoverSummary(fragment.endDetails.fivePrime, fragment.endEnzymes.fivePrime)}`,
      `3' end: ${digestEndHoverSummary(fragment.endDetails.threePrime, fragment.endEnzymes.threePrime)}`,
    ],
  };
}

function csvCell(value: string): string {
  return escapeDelimitedField(neutralizeSpreadsheetFormula(value), ",");
}

export interface DigestModalOptions {
  initialSection?: "saved-sets" | "custom-enzymes";
  app: App;
  plasmid: Plasmid;
  file: TFile;
  /**
   * Optional enzyme name to pre-select when the modal opens. If provided,
   * the modal opens with this enzyme already toggled on and the initial
   * recompute reflects the digest with just this enzyme. Used by the
   * restriction-site context menu ("Digest with EcoRI...") to jump
   * directly into a targeted single-enzyme digest.
   */
  preselectedEnzyme?: string;
  preselectedEnzymes?: readonly string[];
  preselectedRestrictId?: string;
  preselectedEnzymeSetName?: string;
  methylationContext?: DnaMethylationContext;
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  onSelectedEnzymesChange?: (change: DigestSelectedEnzymesChange) => void;
  onSavedEnzymeSetsChange?: (change: DigestSavedEnzymeSetsChange) => void;
  /**
   * Optional workflow provenance for reviewing physical release fragments.
   * This context may rank a unique coordinate-and-cut match, but it never
   * selects a fragment or assigns a cloning role.
   */
  releaseReviewContext?: DigestReleaseReviewContext;
}

export interface DigestReleaseReviewContext {
  workflow: "golden-gate";
  partLabel: string;
  sourceLabel: string;
  enzymeName: string;
  /** Explicit source range only. Omit when the workflow uses the full source. */
  targetRange?: { start: number; end: number };
  /**
   * Explicit user-confirmed return path to the interrupted Golden Gate row.
   * Ranking alone never invokes this callback.
   */
  onApplyRange?: (selection: DigestReleaseRangeSelection) => void;
}

export interface DigestReleaseRangeSelection {
  start: number;
  end: number;
  length: number;
  wrapsOrigin: boolean;
}

function updatedCustomDefinitions(existing: CustomRestrictionEnzymeDefinition[], definition: CustomRestrictionEnzymeDefinition, original?: CustomRestrictionEnzymeDefinition): CustomRestrictionEnzymeDefinition[] {
  const current = existing.find(d => d.name.toLowerCase() === definition.name.toLowerCase());
  if (JSON.stringify(current) !== JSON.stringify(original)) throw new Error("This enzyme changed. Reopen its definition.");
  return [...existing.filter(d => d !== current), definition];
}

/** Workspace settings library, also available before the first plasmid is created. */
export class EnzymeLibraryModal extends MolBioModal {
  private readonly plugin: DigestPluginLike;
  constructor(app: App, plugin: DigestPluginLike, private readonly onChanged?: () => void) {
    super(app, { title: "Enzyme library" });
    this.plugin = plugin;
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    const body = this.contentEl.createDiv();
    const footer = this.contentEl.createDiv();
    renderModalFooter(footer, this, {});
    this.dockFooterToFrame(footer);
    const settings = this.plugin.settings;
    if (!settings || !this.plugin.saveSettings) { body.setText("Enzyme settings unavailable."); return; }
    const definitions = () => sanitizeCustomRestrictionEnzymes(settings.customRestrictionEnzymes);
    const sets = () => sanitizeSavedEnzymeSets(settings.savedEnzymeSets, restrictionEnzymeNameResolver(definitions()));
    const commit = async (changes: DigestLibraryChanges) => {
      await saveDigestLibraryChanges(this.plugin, changes);
      render();
      this.onChanged?.();
    };
    const editEnzyme = (original?: CustomRestrictionEnzymeDefinition) =>
      new CustomRestrictionEnzymeModal(this.app, definitions(), async definition => {
        await commit({ customRestrictionEnzymes: updatedCustomDefinitions(definitions(), definition, original) });
      }, original).open();
    const render = () => {
      body.empty();
      const saved = body.createDiv({ cls: "molbio-digest-saved-set-manager" });
      saved.createEl("h3", { text: "Saved enzyme sets" });
      const name = saved.createEl("input", { type: "text", placeholder: "Set name", attr: { "aria-label": "Set name" } });
      const names = saved.createEl("input", { type: "text", placeholder: "Enzymes, separated by commas", attr: { "aria-label": "Enzyme names" } });
      const action = (parent: HTMLElement, label: string, fn: () => void | Promise<void>) => {
        const button = parent.createEl("button", { text: label, attr: { type: "button" } });
        bindLibraryAction(button, label, fn);
        return button;
      };
      let editing: SavedRestrictionEnzymeSet | undefined;
      action(saved, "Save set", async () => {
        const normalized = normalizeSavedEnzymeSetName(name.value);
        if (!normalized.ok) throw new Error(normalized.message);
        const resolve = restrictionEnzymeNameResolver(definitions());
        const tokens = names.value.split(/[,\s]+/).filter(Boolean);
        if (!tokens.length) throw new Error("Enter at least one enzyme.");
        const unknown = tokens.filter(token => !resolve(token));
        if (unknown.length) throw new Error(`Unknown enzymes: ${unknown.join(", ")}`);
        const now = sets();
        const prior = now.find(set => set.name.toLowerCase() === normalized.name.toLowerCase());
        if (JSON.stringify(prior) !== JSON.stringify(editing)) throw new Error("Choose Edit on the current set before saving changes.");
        await commit({ savedEnzymeSets: upsertSavedEnzymeSet(now, { name: normalized.name, enzymes: tokens }, resolve) });
      });
      const newSet = action(saved, "New set", () => {
        editing = undefined;
        name.readOnly = false;
        name.value = names.value = "";
        newSet.hidden = true;
        name.focus();
      });
      newSet.hidden = true;
      const currentSets = sets();
      if (!currentSets.length) saved.createEl("p", { cls: "molbio-modal-hint", text: "No saved enzyme sets." });
      for (const set of currentSets) {
        const row = saved.createDiv({ cls: "molbio-digest-saved-set-row" });
        row.createSpan({ text: `${set.name} · ${set.enzymes.join(", ")}` });
        action(row, "Edit", () => { editing = set; newSet.hidden = false; name.value = set.name; name.readOnly = true; names.value = set.enzymes.join(", "); names.focus(); });
        action(row, "Delete", async () => {
          if (await confirmDialog(this.app, { title: `Delete set ${set.name}?`, confirmText: "Delete", destructive: true }))
            await commit({ savedEnzymeSets: sets().filter(s => s.name !== set.name) });
        });
      }
      const custom = body.createDiv({ cls: "molbio-digest-custom-enzyme-manager" });
      custom.createEl("h3", { text: "Custom restriction enzymes" });
      action(custom, "Define enzyme", () => { editEnzyme(); });
      const customEnzymes = definitions();
      if (!customEnzymes.length) custom.createEl("p", { cls: "molbio-modal-hint", text: "No custom enzymes." });
      for (const definition of customEnzymes) {
        const row = custom.createDiv({ cls: "molbio-digest-custom-enzyme-row" });
        row.createSpan({ text: `${definition.name} · ${definition.recognition}` });
        action(row, "Edit", () => { editEnzyme(definition); });
        action(row, "Delete", async () => {
          const emptySets = () => sets().filter(s => s.enzymes.every(n => n === definition.name)).map(s => s.name);
          const removed = emptySets();
          const message = "Deleting this enzyme also removes it from saved sets." + (removed.length ? ` Deleting it empties and deletes these sets: ${removed.join(", ")}.` : "");
          if (!await confirmDialog(this.app, { title: `Delete ${definition.name}?`, message, confirmText: "Delete", destructive: true })) return;
          if (emptySets().some(s => !removed.includes(s))) throw new Error("Saved sets changed. Review the deletion again.");
          await commit({
            customRestrictionEnzymes: definitions().filter(d => d.name !== definition.name),
            savedEnzymeSets: sets().map(s => ({ ...s, enzymes: s.enzymes.filter(n => n !== definition.name) })).filter(s => s.enzymes.length),
          });
        });
      }
    };
    render();
  }
}

class CustomRestrictionEnzymeModal extends MolBioModal {
  private readonly existingDefinitions: readonly CustomRestrictionEnzymeDefinition[];
  private readonly onSaveDefinition: (definition: CustomRestrictionEnzymeDefinition) => Promise<void>;

  constructor(
    app: App,
    existingDefinitions: readonly CustomRestrictionEnzymeDefinition[],
    onSaveDefinition: (definition: CustomRestrictionEnzymeDefinition) => Promise<void>,
    private readonly original?: CustomRestrictionEnzymeDefinition,
  ) {
    super(app, { title: original ? "Edit restriction enzyme" : "Define restriction enzyme" });
    this.existingDefinitions = existingDefinitions;
    this.onSaveDefinition = onSaveDefinition;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-custom-restriction-enzyme-modal");

    const status = contentEl.createDiv({
      cls: "molbio-custom-restriction-enzyme-status",
      attr: { role: "status", "aria-live": "polite" },
    });

    const form = contentEl.createEl("form", { cls: "molbio-custom-restriction-enzyme-form" });
    let savingDefinition = false;
    const clearStaleStatus = (): void => {
      if (!savingDefinition) status.setText("");
    };
    form.addEventListener("input", clearStaleStatus);
    form.addEventListener("change", clearStaleStatus);
    const nameInput = this.createTextField(form, "Name", "e.g. BsaXI", "text", "name");
    const recognitionInput = this.createTextField(form, "Recognition motif", "ACGNNNNNCGT", "text", "recognition");

    const chemistryLabel = form.createEl("label", { cls: "molbio-custom-restriction-enzyme-field" });
    chemistryLabel.createSpan({ text: "End chemistry" });
    const chemistrySelect = chemistryLabel.createEl("select", {
      attr: { "data-digest-custom-field": "chemistry" },
    });
    const chemistryOptions: Array<[string, string]> = [
      ["5prime", "5' sticky"],
      ["3prime", "3' sticky"],
      ["blunt", "Blunt"],
      ["typeIIs5", "Type IIS, 5' sticky"],
      ["typeIIs3", "Type IIS, 3' sticky"],
    ];
    for (const [value, label] of chemistryOptions) {
      const option = chemistrySelect.createEl("option", { text: label });
      option.value = value;
    }

    const overhangInput = this.createTextField(form, "Overhang length", "4", "number", "overhang");
    overhangInput.min = "0";
    overhangInput.max = "12";
    overhangInput.step = "1";
    overhangInput.value = "4";

    // Both ordinary and Type IIS definitions require authoritative nick
    // geometry. Reuse the compact two-column fieldset; only the coordinate
    // reference changes with chemistry (motif start vs motif end).
    const nickOffsetFieldset = form.createEl("fieldset", { cls: "molbio-custom-restriction-enzyme-typeiis" });
    const nickOffsetLegend = nickOffsetFieldset.createEl("legend", { text: "Nick offsets from motif start" });
    const offsetGrid = nickOffsetFieldset.createDiv({ cls: "molbio-custom-restriction-enzyme-offset-grid" });
    const topOffsetInput = this.createTextField(offsetGrid, "Top nick offset", "1", "number", "top-offset");
    topOffsetInput.min = "-64";
    topOffsetInput.max = "64";
    topOffsetInput.step = "1";
    topOffsetInput.value = "1";
    const bottomOffsetInput = this.createTextField(offsetGrid, "Bottom nick offset", "5", "number", "bottom-offset");
    bottomOffsetInput.min = "-64";
    bottomOffsetInput.max = "64";
    bottomOffsetInput.step = "1";
    bottomOffsetInput.value = "5";
    const nickOffsetHelp = nickOffsetFieldset.createEl("small", {
      text: "Use base boundaries from 0 (before the first motif base) through the motif length.",
    });

    let bottomOffsetEdited = false;
    const deriveBottomOffset = (): number | null => {
      const topCutOffset = Number(topOffsetInput.value);
      const rawOverhangLength = chemistrySelect.value === "blunt" ? 0 : Number(overhangInput.value);
      if (!Number.isInteger(topCutOffset) || !Number.isInteger(rawOverhangLength)) return null;
      const overhangLength = Math.abs(rawOverhangLength);
      return chemistrySelect.value === "3prime" || chemistrySelect.value === "typeIIs3"
        ? topCutOffset - overhangLength
        : topCutOffset + overhangLength;
    };
    const syncBottomOffset = (force = false): void => {
      if (bottomOffsetEdited && !force) return;
      const bottom = deriveBottomOffset();
      if (bottom !== null) bottomOffsetInput.value = String(bottom);
    };
    const syncNickOffsetState = (forceBottom = false) => {
      const typeIIs = chemistrySelect.value.startsWith("typeIIs");
      nickOffsetLegend.setText(typeIIs
        ? "Nick offsets from motif end"
        : "Nick offsets from motif start");
      nickOffsetHelp.setText(typeIIs
        ? "Positive values cut downstream from the motif end; negative values cut upstream."
        : "Use base boundaries from 0 (before the first motif base) through the motif length.");
      topOffsetInput.min = typeIIs ? "-64" : "0";
      bottomOffsetInput.min = typeIIs ? "-64" : "0";
      topOffsetInput.max = typeIIs ? "64" : "32";
      bottomOffsetInput.max = typeIIs ? "64" : "32";
      overhangInput.disabled = chemistrySelect.value === "blunt";
      if (chemistrySelect.value === "blunt") overhangInput.value = "0";
      else if (overhangInput.value === "0") overhangInput.value = "4";
      syncBottomOffset(forceBottom);
    };
    chemistrySelect.addEventListener("change", () => {
      bottomOffsetEdited = false;
      syncNickOffsetState(true);
    });
    topOffsetInput.addEventListener("input", () => syncBottomOffset());
    overhangInput.addEventListener("input", () => syncBottomOffset());
    bottomOffsetInput.addEventListener("input", () => { bottomOffsetEdited = true; });
    const original = this.original;
    if (original) {
      nameInput.value = original.name;
      nameInput.readOnly = true;
      recognitionInput.value = original.recognition;
      const type = original.typeIIs;
      chemistrySelect.value = type ? type.overhangSide === "5prime" ? "typeIIs5" : "typeIIs3"
        : original.overhang === 0 ? "blunt" : original.overhang > 0 ? "5prime" : "3prime";
      overhangInput.value = String(Math.abs(original.overhang));
      topOffsetInput.value = String(type?.topCutOffset ?? type?.cutOffset ?? original.topCutOffset ?? 0);
      bottomOffsetInput.value = String(type?.bottomCutOffset ?? original.bottomCutOffset ?? deriveBottomOffset());
      bottomOffsetEdited = true;
    }
    syncNickOffsetState();
    const schematic = form.createDiv();

    const actions = form.createDiv({ cls: "molbio-custom-restriction-enzyme-actions" });
    const cancelBtn = actions.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = actions.createEl("button", { cls: "mod-cta", text: "Save enzyme", attr: { type: "submit" } });

    const readDefinition = () => {
      const chemistry = chemistrySelect.value;
      const rawOverhangLength = chemistry === "blunt" ? 0 : Number(overhangInput.value);
      const overhangLength = Number.isInteger(rawOverhangLength) ? Math.abs(rawOverhangLength) : rawOverhangLength;
      const overhang = chemistry === "3prime" || chemistry === "typeIIs3" ? -overhangLength : overhangLength;
      const rawDefinition: Record<string, unknown> = {
        name: nameInput.value,
        recognition: recognitionInput.value,
        overhang,
      };
      const topCutOffset = Number(topOffsetInput.value);
      const bottomCutOffset = Number(bottomOffsetInput.value);
      if (chemistry.startsWith("typeIIs")) {
        rawDefinition.typeIIs = {
          cutOffset: topCutOffset,
          topCutOffset,
          bottomCutOffset,
          overhangLength,
          overhangSide: chemistry === "typeIIs3" ? "3prime" : "5prime",
        };
      } else {
        rawDefinition.topCutOffset = topCutOffset;
        rawDefinition.bottomCutOffset = bottomCutOffset;
      }

      const existingNames = new Set([
        ...ALL_ENZYMES.map((enzyme) => enzyme.name.toLowerCase()),
        ...this.existingDefinitions.filter(d => d.name !== original?.name).map(d => d.name.toLowerCase()),
      ]);
      return normalizeCustomRestrictionEnzymeDefinition(rawDefinition, existingNames);
    };
    const preview = () => {
      schematic.empty();
      const result = readDefinition();
      if (!result.ok) return;
      const enzyme = customRestrictionDefinitionToEnzyme(result.definition);
      const geometry = restrictionCutGeometry({ enzyme, position: 65, strand: 1 }, 192);
      if (geometry) renderRestrictionCutSchematic(schematic, { enzymeName: enzyme.name,
        recognition: enzyme.recognition, strand: 1, typeIIs: !!enzyme.typeIIs }, geometry);
    };
    form.addEventListener("input", preview);
    form.addEventListener("change", preview);
    preview();

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (savingDefinition) return;
      const normalized = readDefinition();
      if (!normalized.ok) {
        status.setAttribute("role", "alert");
        status.setText(normalized.message.replace(/"name" must be a non-empty custom enzyme name/, "Enter an enzyme name")
          .replace(/"recognition"/g, "Recognition motif").replace(/"name"/g, "Name")
          .replace(/typeIIs\./g, "").replace(/topCutOffset/g, "top nick offset").replace(/bottomCutOffset/g, "bottom nick offset")
          .replace(/overhangLength/g, "overhang length").replace(/"typeIIs"/g, "Type IIS").replace(/"/g, ""));
        return;
      }

      savingDefinition = true;
      saveBtn.disabled = true;
      status.setText("Saving enzyme definition…");
      void this.onSaveDefinition(normalized.definition)
        .then(() => this.close())
        .catch((err) => {
          savingDefinition = false;
          saveBtn.disabled = false;
          status.setText(err instanceof Error ? err.message : String(err));
        });
    });

    this.focusInitialControl(original ? recognitionInput : nameInput);
  }

  private createTextField(parent: HTMLElement, label: string, placeholder: string, type: string, field: string): HTMLInputElement {
    const wrapper = parent.createEl("label", { cls: "molbio-custom-restriction-enzyme-field" });
    wrapper.createSpan({ text: label });
    return wrapper.createEl("input", {
      type,
      placeholder,
      attr: {
        "data-digest-custom-field": field,
        autocomplete: "off",
        spellcheck: "false",
      },
    });
  }
}

/** What the common list's empty box says when a Show tab, a search or both leave none of its enzymes. */
const DIGEST_COMMON_EMPTY_VERB: Record<"cutters" | "unique" | "multi" | "nocut", string> = {
  cutters: "cuts this sequence",
  unique: "cuts once",
  multi: "cuts twice or more",
  nocut: "is without a site",
};
function digestCommonEmptyText(filter: keyof typeof DIGEST_COMMON_EMPTY_VERB, search: string): string {
  return `No common enzyme${search ? ` matching ${search}` : ""} ${DIGEST_COMMON_EMPTY_VERB[filter]}.`;
}

/** Append text so that a size never breaks from its unit ("1.5 kb", "50 bp"); the text itself is unchanged. */
function appendKeepingSizesWhole(el: HTMLElement, text: string): void {
  let last = 0;
  for (const match of text.matchAll(/\d[\d,.]*\s(?:bp|kb)\b/g)) {
    const at = match.index ?? 0;
    if (at > last) el.append(text.slice(last, at));
    el.createSpan({ cls: "molbio-digest-gel-note-size", text: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length) el.append(text.slice(last));
}

export class DigestModal extends MolBioModal {
  private readonly plasmid: Plasmid;
  private readonly resultSourceRevision: ResultSourceRevision;
  private readonly file: TFile;
  private ligationSourceSnapshot: VaultPlasmidSourceSnapshot | null = null;
  private readonly initialSection?: DigestModalOptions["initialSection"];
  private readonly preselectedEnzyme?: string;
  private readonly preselectedEnzymes: readonly string[];
  private readonly preselectedRestrictId?: string;
  private readonly preselectedEnzymeSetName?: string;
  private readonly onSelectedEnzymesChange?: (change: DigestSelectedEnzymesChange) => void;
  private readonly onSavedEnzymeSetsChange?: (change: DigestSavedEnzymeSetsChange) => void;
  private readonly releaseReviewContext?: DigestReleaseReviewContext;
  private methylationContext: DnaMethylationContext;
  private hostMethylation?: { dam?: boolean; dcm?: boolean };
  /**
   * Saved reports keyed by digest identity (source path + input revision +
   * enzymes + methylation). Exports of one digest join its report; a
   * different enzyme set never inherits another digest's files.
   */
  private readonly digestReports = new Map<string, {
    path: string;
    source: string | null;
    artifacts: DigestReportArtifact[];
    createdAt: string;
  }>();
  /** Gel PNG written for one digest identity, reused by its report. */
  private readonly digestGelImages = new Map<string, DigestReportArtifact>();
  private exportReportWrite: Promise<void> = Promise.resolve();
  private digestRenderGeneration = 0;
  private digestReviewGeneration = 0;
  private digestRenderFrame: number | null = null;
  private digestRenderTimeout: number | null = null;
  private hasRenderedDigestPreview = false;
  /** Same 8 ms cooperative budget as notebook export planning. Hooks support
   * deterministic task accounting without wall-clock assertions in DOM tests. */
  private digestRenderOptions: {
    sliceBudgetMs?: number;
    now?: () => number;
    yieldToMainThread?: () => Promise<void>;
    onTaskDuration?: (duration: number) => void;
  } = {};
  /** A modal owns one immutable sequence; catalog refresh replaces this cache. */
  private digestResultCache = new Map<string, import("../plasmid/digest").DigestResult>();
  private cancelDigestPreviewButton: HTMLButtonElement | null = null;
  private stagedDigestChoices = new WeakMap<HTMLSelectElement, HTMLElement>();

  /** Set of currently selected enzyme names. */
  private selectedEnzymes: Set<string> = new Set();
  /** Footer action row, captured so recompute() can gate exports on selection. */
  private footerActionsEl: HTMLElement | null = null;
  /** Ligate lives in the footer; the review below the table sets what it ligates. */
  private ligateBtn: HTMLButtonElement | null = null;
  private ligateHintEl: HTMLElement | null = null;
  private digestLigateShown = false;
  private ligatePair: DigestLigatePair | null = null;
  private activeSavedEnzymeSetName: string | null = null;
  private savedSetManagerEl: HTMLElement | null = null;
  private savedSetSearchInputEl: HTMLInputElement | null = null;
  private savedSetListEl: HTMLElement | null = null;
  private customEnzymeListEl: HTMLElement | null = null;
  private selectedEnzymeStripEl: HTMLElement | null = null;
  private advancedDisclosureHandled = false;
  private advancedPickerEl: HTMLDetailsElement | null = null;
  private gelHoverCardEl: HTMLElement | null = null;
  private gelLabelObserver: ResizeObserver | null = null;
  private pickerFitObserver: ResizeObserver | null = null;
  private pendingDeleteSavedSetName: string | null = null;
  private pendingDeleteCustomEnzymeName: string | null = null;
  private savedSetSearchTimer: ReturnType<typeof setTimeout> | null = null;
  private allEnzymesGridRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAllEnzymesGridQuery: string | null = null;
  private handoffInFlight = false;
  /** Unknown preselection names already surfaced to the user this session. */
  private surfacedUnknownEnzymeWarnings = new Set<string>();

  /** Pre-computed site count per enzyme name. */
  private siteCount: Map<string, number> = new Map();
  private uncertainCount: Map<string, number> = new Map();
  private blockedCount: Map<string, number> = new Map();

  /** Pre-computed site arrays per enzyme name (for cache-based recompute). */
  private siteCache: Map<string, import("../plasmid/restrict").RestrictionSite[]> = new Map();

  /** Whether precompute has completed (false during the async defer window). */
  private precomputeDone = false;

  /**
   * Monotonic token shared by initial scans, retries, catalog refreshes, and
   * close. Async completions may only commit while their token is current.
   */
  private digestScanGeneration = 0;

  /** Chip elements keyed by enzyme name, for toggling CSS classes. */
  private chipElements: Map<string, HTMLElement> = new Map();

  /**
   * The search box and the cut-count "Show:" filter both gate chip
   * visibility. They are tracked here so a single authority (applyChipVisibility)
   * can AND both predicates; independent writes of `chip.style.display`
   * would let the later interaction clobber the earlier one.
   */
  private activeChipFilter: "cutters" | "unique" | "multi" | "nocut" = "cutters";
  private currentChipQuery = "";
  /** The search as the person typed it (the lowercase copy above filters); the empty list's line quotes it. */
  private currentChipQueryText = "";

  /** Track the hovered chip so a new chip can end its hover state before
   * Obsidian shows a tooltip at the old position. */
  private _lastHoveredChip: HTMLElement | null = null;

  // ── Virtualized All Enzymes grid state ────────────────────────────────────
  /** All enzyme data currently loaded into the virtual grid (after filtering). */
  private virtualEnzymeData: import("../plasmid/restrict").Enzyme[] = [];
  /** How many chips have been materialized into the DOM so far. */
  private virtualizedCount = 0;
  /** Sentinel element at the bottom of the grid used by IntersectionObserver. */
  private virtualSentinel: HTMLElement | null = null;
  /** The IntersectionObserver driving lazy chip materialization. */
  private virtualObserver: IntersectionObserver | null = null;
  /** Batch size for each lazy materialization step. */
  private static readonly VIRTUAL_BATCH = 50;

  /** Elements that get rebuilt on every digest recompute. */
  private summaryEl!: HTMLElement;
  private cutLocationsEl!: HTMLElement;
  private previewLadder?: keyof typeof GEL_LADDERS;
  private agarosePercent?: keyof typeof AGAROSE_RANGES;
  private savePathHint?: HTMLElement;
  private gelEl!: HTMLElement;
  private tableEl!: HTMLElement;

  private activeFragmentActionMenu: Menu | null = null;
  private gelLinkListeners: AbortController | null = null;
  private ligationRoleSelection: {
    backboneKey: string | null;
    insertKey: string | null;
  } = { backboneKey: null, insertKey: null };
  /** The two result disclosures keep their state across recomputes. `null` follows a cut or an enzyme the dialog was launched for. */
  private cutLocationsOpen: boolean | null = null;
  private ligationReviewOpen = false;
  /** The dialog's height at rest and the height this view last wrote (a person's own resize is left alone). */
  private digestRestHeight = 0;
  private digestAppliedHeight = 0;
  /** The first result grows the dialog once for a cut chosen on the map; later runs keep the height and scroll. */
  private digestPreselectedCutGrown = false;

  // ── Top-level search state ────────────────────────────────────────────────
  /** Whether the "All enzymes" section was collapsed before the search opened it. */
  private allEnzymesWasCollapsed = true;
  /** Reference to the "All enzymes" body panel (set during buildEnzymePicker). */
  private allEnzymesBody!: HTMLElement;
  /** Reference to the "All enzymes" toggle indicator span. */
  /** Reference to the "All enzymes" disclosure button. */
  private allEnzymesHeaderBtn!: HTMLButtonElement;
  /** Reference to the common enzyme chip grid. */
  private commonEnzymesGrid!: HTMLElement;
  private commonEnzymesBand: HTMLElement | null = null;
  private commonEnzymesEmptyEl: HTMLElement | null = null;
  /** Reference to the "All enzymes" chip grid. */
  private allEnzymesGrid!: HTMLElement;
  /** Reference to the inner filter input inside the "All enzymes" panel. */
  private innerFilterInput!: HTMLInputElement;
  private enzymeSearchEmptyEl: HTMLElement | null = null;

  constructor(opts: DigestModalOptions) {
    super(opts.app, {
      title: `Restriction digest — ${compactDisplayName(opts.plasmid.name, "plasmid", 34)}`,
      size: "lg",
    });
    // Keep computation input detached from a live map/model that may refresh
    // while the modal is open. Never recapture from the note when saving.
    this.plasmid = { ...opts.plasmid, features: opts.plasmid.features.map((feature) => ({ ...feature })) };
    this.file = opts.file;
    const sourceFrontmatter = this.app.metadataCache?.getFileCache(this.file)?.frontmatter;
    const sourceId = [sourceFrontmatter?.molbio_id, sourceFrontmatter?.["molbio-id"], this.plasmid.id]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    this.resultSourceRevision = captureResultSourceRevision(this.file.path, { ...this.plasmid, id: sourceId }, "template-bases-v1");
    this.preselectedEnzyme = opts.preselectedEnzyme;
    this.preselectedEnzymes = opts.preselectedEnzymes ?? [];
    this.preselectedRestrictId = opts.preselectedRestrictId?.trim() || undefined;
    this.preselectedEnzymeSetName = opts.preselectedEnzymeSetName?.trim() || undefined;
    this.initialSection = opts.initialSection;
    const defaults = hostMethylationPreset(this.digestPlugin()?.settings?.defaultHostMethylation);
    this.hostMethylation = opts.hostMethylation ? { ...opts.hostMethylation } : opts.methylationContext ? undefined : defaults.hostMethylation;
    this.methylationContext = opts.hostMethylation?.dam === true ? "dam-methylated" : opts.hostMethylation?.dam === false ? "dam-unmethylated" : opts.methylationContext ?? defaults.methylationContext;
    this.onSelectedEnzymesChange = opts.onSelectedEnzymesChange;
    this.onSavedEnzymeSetsChange = opts.onSavedEnzymeSetsChange;
    this.releaseReviewContext = opts.releaseReviewContext;
  }

  /**
   * Continue the interrupted digest workflow after sequence recovery.
   * Re-read the note instead of reusing the length-only plasmid captured by
   * this modal so the reopened digest scans the bases that were just applied.
   */
  private async reopenAfterSequenceRecovery(): Promise<void> {
    try {
      const source = await this.app.vault.cachedRead(this.file);
      const block = extractFirstPlasmidBlock(source);
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (!parsed?.ok || !parsed.plasmid.sequence) {
        notify.warn("Sequence was added, but Restriction digest could not reopen. Open the plasmid note and run Restriction digest again.");
        return;
      }
      new DigestModal({
        app: this.app,
        plasmid: parsed.plasmid,
        file: this.file,
        preselectedEnzyme: this.preselectedEnzyme,
        preselectedEnzymes: this.preselectedEnzymes,
        preselectedRestrictId: this.preselectedRestrictId,
        preselectedEnzymeSetName: this.preselectedEnzymeSetName,
        methylationContext: this.methylationContext,
        hostMethylation: this.hostMethylation,
        onSelectedEnzymesChange: this.onSelectedEnzymesChange,
        onSavedEnzymeSetsChange: this.onSavedEnzymeSetsChange,
        releaseReviewContext: this.releaseReviewContext,
      }).open();
    } catch {
      notify.warn("Sequence was added, but Restriction digest could not reopen. Open the plasmid note and run Restriction digest again.");
    }
  }

  /**
   * Recompute after the source changed: re-read the note from disk and reopen
   * the digest on its current sequence with the same enzymes selected.
   */
  private async reopenWithCurrentSource(enzymeNames: readonly string[]): Promise<void> {
    try {
      const source = await this.app.vault.read(this.file);
      const block = extractFirstPlasmidBlock(source);
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (!parsed?.ok || !parsed.plasmid.sequence) {
        notify.warn(`${this.file.path} no longer has a readable sequence. Open the note and run Restriction digest again.`);
        return;
      }
      new DigestModal({
        app: this.app,
        plasmid: parsed.plasmid,
        file: this.file,
        preselectedEnzymes: [...enzymeNames],
        methylationContext: this.methylationContext,
        hostMethylation: this.hostMethylation,
        onSelectedEnzymesChange: this.onSelectedEnzymesChange,
        onSavedEnzymeSetsChange: this.onSavedEnzymeSetsChange,
        releaseReviewContext: this.releaseReviewContext,
      }).open();
    } catch {
      notify.warn("Restriction digest could not reopen. Open the plasmid note and run Restriction digest again.");
    }
  }

  private openSequenceRecovery(): void {
    if (this.handoffInFlight) return;
    this.handoffInFlight = true;
    void import("./sequence-recovery-modal")
      .then(({ SequenceRecoveryModal }) => {
        if (!this.contentEl.isConnected) return;
        const recoveryModal = new SequenceRecoveryModal({
          app: this.app,
          file: this.file,
          onApplied: () => {
            void this.reopenAfterSequenceRecovery();
          },
        });
        this.closeNow();
        recoveryModal.open();
      })
      .catch((error) => {
        notify.error("Open sequence recovery", error);
      })
      .finally(() => {
        this.handoffInFlight = false;
      });
  }

  onOpen(): void {
    super.onOpen();
    this.advancedDisclosureHandled = false;
    // Viz-with-canvas preset. Digest is form-first, not a graph
    // canvas: keep it wide enough for enzyme chips but below the huge graph
    // preset so the workflow feels like a compact precision instrument.
    // A narrow window (the 600 px narrow picker) gets a taller frame, so the
    // smallest band of a double digest stays above the footer at 760 px high.
    // 1,120 x 780 px gives the fragment table its Role column; at rest (680 px) the picker, gel and initial
    // fragment rows fit above the footer without scrolling, and disclosures grow up to 780 px.
    this.setVizCanvasSize({ maxW: 1120, maxH: 780, vwFrac: 0.88, vhFrac: window.innerWidth < 720 ? 0.95 : 0.85 });
    // The picker, the gel and the fragment list fit 680 px with the two result disclosures closed; opening one
    // grows the dialog to the 780 px ceiling (see syncDigestDialogHeight).
    this.restDigestDialogHeight();
    // Reserve the loading frame itself. Its flex body can then use all space
    // above the pinned footer, including after a native resize in either direction.
    if (!this.plasmid.sequence) {
      this.modalEl.style.removeProperty("height");
      this.modalEl.classList.add("molbio-digest-frame-auto-height");
    }
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-digest-modal");
    requestAnimationFrame(() => anchorModalTop(this, { reset: true }));

    if (!this.plasmid.sequence) {
      // Canonical empty state: icon → H3 title → muted desc → footer-anchored CTA.
      const emptyEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "dna");
      emptyEl.createEl("h3", {
        text: `No sequence attached to "${this.plasmid.name}".`,
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        text: "Restriction digest simulation requires bases. Add sequence to this plasmid to continue here, or import a separate plasmid note.",
        cls: "molbio-modal-empty-state-desc",
      });
      const exampleBlock = emptyEl.createEl("pre", { cls: "molbio-lineage-how-example" });
      exampleBlock.setText("sequence: ATGCGT…");
      const actions = emptyEl.createDiv({ cls: "molbio-primer-empty-actions" });
      const addSequenceBtn = actions.createEl("button", {
        cls: "mod-cta",
        text: "Add sequence",
        attr: { type: "button" },
      });
      addSequenceBtn.addEventListener("click", () => this.openSequenceRecovery());
      const importBtn = actions.createEl("button", {
        text: "Import as new plasmid",
        attr: { type: "button" },
      });
      importBtn.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        const opened = commands?.executeCommandById?.("molbio:new-plasmid-imports") === true
          || commands?.executeCommandById?.("new-plasmid-imports") === true;
        if (!opened) {
          notify.openFailed("sequence import");
          return;
        }
        this.closeNow();
      });
      const btnRow = contentEl.createDiv({ cls: "molbio-digest-footer" });
      renderModalFooter(btnRow, this, { actions: [], closeLabel: "Close" });
      this.focusInitialControl(addSequenceBtn);
      return;
    }

    // Show a paint-first skeleton, then run the initial scan in a guarded
    // generation. Failures become a retryable in-modal state instead of an
    // unhandled rejection that leaves "Scanning enzymes…" behind forever.
    const scanStateEl = contentEl.createDiv({ cls: "molbio-digest-scan-state" });
    this.startInitialDigestScan(scanStateEl);
    this.observePickerFit();
  }

  onClose(): void {
    // Invalidate every outstanding initial scan, retry, or catalog refresh
    // before tearing down the DOM and caches.
    this.digestScanGeneration += 1;
    this.digestRenderGeneration += 1;
    this.cancelPendingEnzymeSearchWork();
    this.cancelDigestRenderFrame();
    this.gelLabelObserver?.disconnect();
    this.gelLabelObserver = null;
    this.pickerFitObserver?.disconnect();
    this.pickerFitObserver = null;
    this.hasRenderedDigestPreview = false;
    this.precomputeDone = false;
    this.handoffInFlight = false;
    clearObsidianTooltips();
    this.closeFragmentActionMenu();
    this.gelLinkListeners?.abort();
    this.gelLinkListeners = null;
    // Disconnect virtual observer and clear caches.
    if (this.virtualObserver) {
      this.virtualObserver.disconnect();
      this.virtualObserver = null;
    }
    this.siteCache.clear();
    this.digestResultCache?.clear();
    this.advancedPickerEl = null;
    this.gelHoverCardEl?.remove();
    this.gelHoverCardEl = null;
    // Clear the reserved min-height so the contentEl is reset for next open.
    this.contentEl.style.removeProperty("min-height");
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Pre-computation
  // ──────────────────────────────────────────────────────────────────────────

  private digestPlugin(): DigestPluginLike | undefined {
    const app: App & { plugins?: { plugins?: Record<string, DigestPluginLike> } } = this.app;
    return getMolBioPlugin(app.plugins?.plugins);
  }

  private customRestrictionDefinitions(): CustomRestrictionEnzymeDefinition[] {
    return sanitizeCustomRestrictionEnzymes(this.digestPlugin()?.settings?.customRestrictionEnzymes);
  }

  private digestEnzymeResolver(): RestrictionEnzymeNameResolver {
    return restrictionEnzymeNameResolver(this.customRestrictionDefinitions());
  }

  private allDigestEnzymes(): Enzyme[] {
    return mergeRestrictionEnzymes(ALL_ENZYMES, this.customRestrictionDefinitions());
  }

  private commonDigestEnzymes(): Enzyme[] {
    return COMMON_ENZYMES;
  }

  private selectedDigestEnzymes(): Enzyme[] {
    const selected = new Set(this.selectedEnzymes);
    return this.allDigestEnzymes().filter((enzyme) => selected.has(enzyme.name));
  }

  private canonicalDigestEnzymeNames(names: readonly string[]): string[] {
    return canonicalDigestEnzymeNames(names, this.digestEnzymeResolver());
  }

  /**
   * Build a complete cache snapshot without mutating live modal state.
   * Callers commit only after their generation is still current, which keeps
   * rejected or stale scans from exposing half-cleared cache state.
   */
  private async precomputeSiteCounts(
    methylationContext: DnaMethylationContext = this.methylationContext,
  ): Promise<DigestSiteSnapshot> {
    const seq = this.plasmid.sequence ?? "";
    const siteCount = new Map<string, number>();
    const blockedCount = new Map<string, number>();
    const siteCache = new Map<string, RestrictionSite[]>();
    if (!seq) {
      return { siteCount, siteCache, methylationContext };
    }
    // Capture before scanning, never at hand-off/save time. Keep the first
    // snapshot across catalog refreshes so newer note bytes cannot relabel
    // fragments computed from this modal's immutable input.
    let sourceSnapshot = this.ligationSourceSnapshot ?? undefined;
    if (!sourceSnapshot) {
      try {
        const captured = await captureVaultPlasmidSource(this.app, this.resultSourceRevision.path);
        // Compare original parsed annotations, before source capture's lazy
        // feature ids: the result-source revision alone omits annotation
        // fields such as names and coding qualifiers transferred at hand-off.
        const capturedInput = parsePlasmidBlock(extractFirstPlasmidBlock(captured.source) ?? "");
        const annotationsMatch = capturedInput.ok
          && capturedInput.plasmid.features.length === this.plasmid.features.length
          && capturedInput.plasmid.features.every((feature, index) => {
            const reviewed = this.plasmid.features[index];
            return (Object.keys({ ...feature, ...reviewed }) as (keyof typeof feature)[])
              .every((key) => feature[key] === reviewed[key]);
          });
        if (captureResultSourceRevision(captured.path, captured.plasmid, "template-bases-v1").revision === this.resultSourceRevision.revision
          && annotationsMatch
          && (!this.resultSourceRevision.id || captured.id === this.resultSourceRevision.id)) sourceSnapshot = captured;
      } catch {
        // Analysis can still run; a hand-off without a checked parent refuses.
      }
    }
    const topo = this.plasmid.topology;
    const enzymes = this.allDigestEnzymes();
    // Single bulk scan instead of scanning per enzyme; tally each enzyme's sites
    // in one pass. `findRestrictionSitesAsync` offloads to the WASM engine when
    // enabled, keeping the main thread responsive while the loading state shows.
    for (const enz of enzymes) siteCount.set(enz.name, 0);
    // The host decides which sites the digest cuts: count those, and name the rest as blocked.
    const hostMethylation = this.hostMethylation ? { ...this.hostMethylation } : undefined;
    const { methylationMode } = digestMethylationOptions({ methylationContext, hostMethylation });
    const all = await findRestrictionSitesAsync(seq, enzymes, topo, {
      methylationContext,
      hostMethylation,
    });
    // Cache per-enzyme site arrays so recompute() can skip re-scanning.
    for (const enz of enzymes) siteCache.set(enz.name, []);
    for (const site of all) {
      const name = site.enzyme.name;
      if (!site.enzyme.digestUnavailableReason) {
        const tally = isMethylationBlockedSite(site, methylationMode) ? blockedCount : siteCount;
        tally.set(name, (tally.get(name) ?? 0) + 1);
      }
      siteCache.get(name)?.push(site);
    }
    // An enzyme whose only site holds an ambiguous base may cut: keep it
    // selectable, so its digest can say so.
    const uncertainCount = new Map<string, number>();
    const steps = uncertainRestrictionSites(seq, topo, enzymes.filter((enzyme) =>
      !enzyme.digestUnavailableReason && enzymeIsActiveForMethylationContext(enzyme, methylationContext)));
    let step;
    while (!(step = steps.next()).done);
    for (const site of step.value ?? []) uncertainCount.set(site.enzyme.name, (uncertainCount.get(site.enzyme.name) ?? 0) + 1);
    return { siteCount, siteCache, uncertainCount, blockedCount, methylationContext, sourceSnapshot };
  }

  private commitSiteSnapshot(snapshot: DigestSiteSnapshot): void {
    this.ligationSourceSnapshot = snapshot.sourceSnapshot ?? this.ligationSourceSnapshot;
    this.siteCount = snapshot.siteCount;
    this.uncertainCount = snapshot.uncertainCount ?? new Map<string, number>();
    this.blockedCount = snapshot.blockedCount ?? new Map<string, number>();
    this.siteCache = snapshot.siteCache;
    this.digestResultCache?.clear();
    this.methylationContext = snapshot.methylationContext;
    this.precomputeDone = true;
  }

  /** A definite site, one an ambiguous base may complete, or a blocked one (selectable so the digest can say why it does not cut). */
  private mayCut(name: string): boolean {
    return (this.siteCount.get(name) ?? 0) > 0 || !!this.uncertainCount?.has(name) || (this.blockedCount?.get(name) ?? 0) > 0;
  }

  private isCurrentDigestScan(generation: number): boolean {
    return generation === this.digestScanGeneration && this.contentEl.isConnected;
  }

  /**
   * Start (or retry) the paint-first initial scan. The async body catches its
   * own rejection so the setTimeout boundary cannot create an unhandled
   * promise. Reusing one host also makes rapid retry clicks idempotent.
   */
  private startInitialDigestScan(scanStateEl: HTMLElement): void {
    const generation = ++this.digestScanGeneration;
    this.precomputeDone = false;
    this.siteCount.clear();
    this.blockedCount.clear();
    this.siteCache.clear();

    scanStateEl.empty();
    scanStateEl.removeClass("is-error");
    scanStateEl.setAttribute("role", "status");
    scanStateEl.setAttribute("aria-live", "polite");
    const skeletonEl = scanStateEl.createDiv({ cls: "molbio-digest-skeleton" });
    skeletonEl.createSpan({ cls: "molbio-digest-skeleton-spinner" });
    skeletonEl.createSpan({
      text: "Scanning enzymes\u2026",
      cls: "molbio-digest-skeleton-text",
    });

    window.setTimeout(() => {
      void this.runInitialDigestScan(scanStateEl, generation);
    }, 0);
  }

  private async runInitialDigestScan(scanStateEl: HTMLElement, generation: number): Promise<void> {
    try {
      const snapshot = await this.precomputeSiteCounts(this.methylationContext);
      if (!this.isCurrentDigestScan(generation)) return;
      this.commitSiteSnapshot(snapshot);
      scanStateEl.remove();
      this.renderDigestWorkbench();
    } catch (error) {
      if (!this.isCurrentDigestScan(generation)) return;
      this.precomputeDone = false;
      this.siteCount.clear();
      this.blockedCount.clear();
      this.siteCache.clear();
      this.renderInitialDigestScanError(scanStateEl, error);
    }
  }

  private renderInitialDigestScanError(scanStateEl: HTMLElement, error: unknown): void {
    // `empty()` removes the spinner/skeleton node rather than leaving its
    // loading chrome around an error message.
    scanStateEl.empty();
    scanStateEl.addClass("is-error");
    scanStateEl.setAttribute("role", "alert");
    const errorEl = scanStateEl.createDiv({ cls: "molbio-digest-scan-error" });
    errorEl.createEl("strong", {
      text: "Restriction-site scan failed.",
      cls: "molbio-digest-skeleton-text",
    });
    errorEl.createSpan({
      text: error instanceof Error && error.message.trim()
        ? ` ${error.message}`
        : " The enzyme catalog could not be scanned.",
      cls: "molbio-digest-skeleton-text",
    });
    const retryBtn = errorEl.createEl("button", {
      text: "Retry scan",
      attr: { type: "button" },
    });
    retryBtn.addEventListener("click", () => this.startInitialDigestScan(scanStateEl), { once: true });
  }

  private renderDigestWorkbench(): void {
    const { contentEl } = this;

    // Honor preselected enzymes (from e.g. restriction-site context menu
    // or side-panel saved-set handoff). Names that cannot be resolved are
    // surfaced as a warning and are never included in the digest selection.
    const initialResolution = resolveDigestEnzymeNames([
      ...(this.preselectedEnzyme ? [this.preselectedEnzyme] : []),
      ...this.preselectedEnzymes,
    ], this.digestEnzymeResolver());
    this.surfaceUnknownDigestEnzymes(initialResolution.unknownNames, "preselected digest enzymes");
    const initialNames = initialResolution.names;
    if (initialNames.length > 0) {
      this.commitSelectedEnzymeChange("initial", () => {
        for (const name of initialNames) {
          if (this.siteCount.has(name)) this.selectedEnzymes.add(name);
        }
      }, {
        sync: false,
        recompute: false,
        emitWhenUnchanged: true,
        savedEnzymeSetName: this.preselectedEnzymeSetName ?? null,
      });
    }

    // Keep the gel and, under it, the fragment table beside the picker and cut
    // locations, so results are in view while choosing a second enzyme.
    const resultSection = contentEl.createDiv({ cls: "molbio-digest-result-section" });
    const resultGrid = resultSection.createDiv({ cls: "molbio-digest-result-grid" });
    const pickerStack = resultGrid.createDiv({ cls: "molbio-digest-picker-stack" });
    this.buildEnzymePicker(pickerStack);
    this.applyChipVisibility();
    this.summaryEl = pickerStack.createDiv({ cls: "molbio-digest-summary" });
    this.summaryEl.id = "molbio-digest-export-availability";
    this.cutLocationsEl = pickerStack.createDiv({ cls: "molbio-digest-cut-locations" });
    this.gelEl = resultGrid.createDiv({ cls: "molbio-digest-gel" });
    this.tableEl = resultGrid.createDiv({ cls: "molbio-digest-fragment-table-wrap" });

    const footer = resultSection.createDiv({ cls: "molbio-digest-footer" });
    const footerResult = renderModalFooter(footer, this, {
      actions: [
        {
          label: "Export…",
          onClick: () => this.openExportMenu(exportButton!),
          // Same text while busy, so the menu is placed from the button as painted.
          busyLabel: "Export…",
        },
        {
          label: "Save digest result",
          description: "Save a report note with the fragment table and gel, linked to this construct.",
          primary: true,
          busyLabel: "Saving…",
          onClick: () => this.saveDigestResult(),
        },
      ],
      layout: "compact",
      closeLabel: "Close",
    });
    this.savePathHint = footerResult.actionsEl.createDiv({ cls: "molbio-modal-footer-hint" });
    footerResult.actionsEl.prepend(this.savePathHint);
    this.footerActionsEl = footerResult.actionsEl;
    const exportButton = this.footerActionsEl.querySelector<HTMLButtonElement>("button.molbio-modal-footer-action");
    exportButton?.setAttribute("aria-haspopup", "menu");
    exportButton?.setAttribute("aria-expanded", "false");
    this.footerActionsEl.querySelectorAll<HTMLButtonElement>("button.molbio-modal-footer-action")
      .forEach((button) => { button.disabled = true; });
    this.renderDigestLigate(footerResult.closeBtn);
    this.recompute();
    if (this.initialSection) {
      this.setDigestSelectionEditing(true);
      const target = this.initialSection === "saved-sets" ? this.savedSetSearchInputEl
        : this.customEnzymeListEl?.parentElement?.querySelector("button");
      target?.focus();
    }
  }

  /**
   * The footer's one Export… button opens the three exports in a menu, so the
   * footer stays one row in a narrow pane. One export runs at a time.
   */
  private openExportMenu(trigger: HTMLButtonElement): void {
    const rect = trigger.getBoundingClientRect();
    this.closeFragmentActionMenu();
    const menu = new Menu();
    const exports: Array<[string, string, () => void | Promise<void>]> = [
      ["Copy all fragments as FASTA", "copy", () => this.copyAllAsFasta()],
      ["Export CSV", "file-spreadsheet", () => this.exportCsv()],
      ["Export gel as PNG", "image", () => this.exportGelAsPng()],
    ];
    for (const [label, icon, run] of exports) {
      menu.addItem((item) => item.setTitle(label).setIcon(icon).onClick(async () => {
        if (trigger.getAttribute("aria-busy") === "true") return;
        const idleLabel = trigger.textContent ?? "Export…";
        trigger.setAttribute("aria-busy", "true");
        trigger.setAttribute("aria-disabled", "true");
        trigger.setText("Exporting…");
        try {
          await run();
        } catch (err) {
          notify.error(label, err);
        } finally {
          trigger.removeAttribute("aria-busy");
          trigger.removeAttribute("aria-disabled");
          trigger.setText(idleLabel);
        }
      }));
    }
    menu.onHide(() => {
      trigger.setAttribute("aria-expanded", "false");
      if (this.activeFragmentActionMenu === menu) this.activeFragmentActionMenu = null;
      trigger.focus();
    });
    this.activeFragmentActionMenu = menu;
    trigger.setAttribute("aria-expanded", "true");
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
    // Obsidian lifts a menu that would leave the window by its own height,
    // which lands it on the button; sit it just above the button instead.
    const menuEl = (menu as unknown as { dom?: HTMLElement }).dom;
    if (menuEl && menuEl.getBoundingClientRect().top < rect.bottom) {
      menuEl.style.top = `${Math.max(0, rect.top - menuEl.offsetHeight - 4)}px`;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Enzyme picker
  // ──────────────────────────────────────────────────────────────────────────

  private buildEnzymePicker(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-digest-picker-section" });

    // Section header
    section.createEl("h4", { text: "Select enzymes", cls: "molbio-digest-section-header" });

    const methylationControl = section.createDiv({
      cls: "molbio-digest-methylation-control",
    });
    const methylationLabel = methylationControl.createEl("label", {
      cls: "molbio-custom-restriction-enzyme-field",
    });
    methylationLabel.createSpan({ text: "Host methylation" });
    const methylationSelect = methylationLabel.createEl("select", {
      attr: {
        "aria-label": "Host methylation for restriction digest",
        name: "digest-methylation-context",
      },
    });
    for (const [value, label] of Object.entries(HOST_METHYLATION_PRESETS)) {
      const option = methylationSelect.createEl("option", { text: label });
      option.value = value;
    }
    const selectedMethylationValue = () => this.hostMethylation?.dcm === true
      ? (this.methylationContext === "dam-methylated" ? "dam-dcm-methylated" : "dcm-methylated") : this.methylationContext;
    methylationSelect.value = selectedMethylationValue();
    methylationControl.createEl("p", {
      cls: "molbio-digest-section-lede",
      text: "DpnI requires dam-methylated DNA; DpnII and MboI require unmethylated GATC.",
    });
    let methylationRequestGeneration = 0;
    methylationSelect.addEventListener("change", () => {
      const value = methylationSelect.value;
      const preset = hostMethylationPreset(value);
      const next = preset.methylationContext;
      const previous = this.methylationContext;
      const previousHost = this.hostMethylation;
      this.hostMethylation = preset.hostMethylation;
      const controlGeneration = ++methylationRequestGeneration;
      this.methylationContext = next;
      methylationSelect.disabled = true;
      void this.refreshDigestEnzymeCatalog(undefined, {
        rollbackMethylationContext: previous,
      })
        .catch((error) => {
          if (controlGeneration !== methylationRequestGeneration) return;
          this.hostMethylation = previousHost;
          methylationSelect.value = selectedMethylationValue();
          this.recompute();
          notify.warn(
            `Could not rescan restriction sites for the selected methylation context: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          if (controlGeneration === methylationRequestGeneration) {
            methylationSelect.disabled = false;
          }
        });
    });

    // ── Top-level unified search ───────────────────────────────────────────
    const topSearch = section.createEl("input", {
      type: "text",
      placeholder: "Search enzymes\u2026",
      cls: "molbio-digest-search",
      attr: {
        "aria-label": "Search restriction enzymes",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    this.focusInitialControl(topSearch);
    topSearch.addEventListener("blur", () => clearObsidianTooltips());
    topSearch.addEventListener("pointerleave", () => clearObsidianTooltips());
    // Tab and Down move directly to a matching enzyme, past bulk-selection
    // controls. Enter picks the exact name, or the only match.
    topSearch.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.isComposing || !["ArrowDown", "Enter", "Tab"].includes(ev.key) || (ev.key === "Tab" && ev.shiftKey)) return;
      this.flushPendingAllEnzymesGridRefresh();
      const chips = this.visibleEnzymeChips();
      const q = topSearch.value.trim().toLowerCase();
      const named = (chip: HTMLElement) => chip.querySelector(".molbio-digest-chip-name")?.textContent?.toLowerCase() ?? "";
      const matching = chips.filter((chip) => named(chip).includes(q));
      if (ev.key === "ArrowDown" || ev.key === "Tab") {
        if (ev.key === "Tab" && !q) return;
        if (!matching[0]) return;
        ev.preventDefault();
        matching[0].focus();
        return;
      }
      if (!q) return;
      const exact = this.digestEnzymeResolver()(q);
      // Hidden exact names and ambiguous catalog queries must never fall
      // through to a different enzyme that happens to remain visible.
      if (exact && !this.mayCut(exact.name)) return;
      const target = matching.find((chip) => named(chip) === q)
        ?? (!exact && this.allDigestEnzymes().filter((enzyme) => enzyme.name.toLowerCase().includes(q)).length === 1 ? matching[0] : null);
      if (!target) return;
      ev.preventDefault();
      if (target.getAttribute("aria-selected") !== "true") target.click();
      this.clearEnzymeSearch();
    });
    this.enzymeSearchEmptyEl = section.createDiv({
      cls: "molbio-digest-enzyme-search-empty", attr: { role: "status" },
    });
    this.enzymeSearchEmptyEl.hidden = true;

    topSearch.addEventListener("input", () => {
      const q = topSearch.value.trim().toLowerCase();
      this.currentChipQuery = q;
      this.currentChipQueryText = topSearch.value.trim();

      const { nonCommonMatches } = this.updateEnzymeSearchEmptyStatus(topSearch.value);
      this.applyChipVisibility();

      let expandedFromCollapsed = false;
      if (q !== "") {
        if (this.allEnzymesBody.hasClass("is-collapsed")) {
          this.allEnzymesWasCollapsed = true;
          if (nonCommonMatches.length > 0) {
            this.setAllEnzymesCollapsed(false);
            expandedFromCollapsed = true;
          }
        }
        // Hide inner filter — top-level search takes over
        this.innerFilterInput.hide();
      } else {
        // Restore collapsed state and show inner filter again
        if (this.allEnzymesWasCollapsed) {
          this.setAllEnzymesCollapsed(true);
        }
        this.innerFilterInput.style.removeProperty("display");
        this.innerFilterInput.value = "";
      }

      if (q === "" && this.allEnzymesBody.hasClass("is-collapsed") && this.allEnzymesGrid.childElementCount === 0) {
        this.cancelPendingAllEnzymesGridRefresh();
      } else if (
        expandedFromCollapsed
        || (nonCommonMatches.length > 0 && this.allEnzymesGrid.childElementCount === 0 && !this.allEnzymesBody.hasClass("is-collapsed"))
      ) {
        this.cancelPendingAllEnzymesGridRefresh();
        this.refreshAllEnzymesGrid(this.allEnzymesGrid, topSearch.value);
        if (this.virtualEnzymeData.length === 0 && this.currentChipQuery !== "") {
          this.applyChipVisibility();
        }
      } else {
        this.scheduleAllEnzymesGridRefresh(topSearch.value);
      }
    });

    // ── Saved enzyme sets (search / load / save / delete) ────────────────
    // Keep repeated enzyme choices close at hand without turning the
    // picker into a toolbar wall. Use a quiet searchable list so large custom
    // digest panels are scannable, previewable, and deletion-safe.
    const setsManager = section.createDiv({ cls: "molbio-digest-saved-set-manager" });
    this.savedSetManagerEl = setsManager;
    const setsHeader = setsManager.createDiv({ cls: "molbio-digest-saved-set-header" });
    const setsTitle = setsHeader.createDiv({ cls: "molbio-digest-saved-set-title" });
    setsTitle.createSpan({ text: "Saved enzyme sets", cls: "molbio-digest-saved-set-heading" });
    setsTitle.createSpan({ text: "Search, preview, and reuse custom digest panels", cls: "molbio-digest-saved-set-subtitle" });
    const setsActions = setsHeader.createDiv({ cls: "molbio-digest-saved-set-actions" });

    const btnSaveSet = createDigestToolbarButton(setsActions, "Save current", "save");
    bindLibraryAction(btnSaveSet, "Save enzyme set", async () => {
      if (this.selectedEnzymes.size === 0) {
        notify.warn("Select at least one enzyme first.");
        return;
      }
      const name = await promptDialog(this.app, {
        title: "Save enzyme set",
        message: "Enter a name for this enzyme set.",
        placeholder: "e.g. HindIII + EcoRI",
        submitText: "Save",
      });
      if (!name) return;
      const normalizedName = normalizeSavedEnzymeSetName(name);
      if (!normalizedName.ok) {
        notify.warn(normalizedName.message);
        return;
      }
      const plugin = this.digestPlugin();
      if (!plugin?.settings || !plugin.saveSettings) throw new Error("MolBio settings are unavailable.");
      const resolveEnzyme = this.digestEnzymeResolver();
      const sets = this.getSavedEnzymeSets();
      const entry: SavedRestrictionEnzymeSet = {
        name: normalizedName.name,
        enzymes: this.canonicalDigestEnzymeNames([...this.selectedEnzymes]),
      };
      const nextSets = upsertSavedEnzymeSet(sets, entry, resolveEnzyme);
      const invalidSets = this.invalidSavedEnzymeSets(resolveEnzyme)
        .filter((set) => set.name.toLowerCase() !== entry.name.toLowerCase());
      await saveDigestLibraryChanges(plugin, { savedEnzymeSets: [...nextSets, ...invalidSets] });
      notify.ok(`Enzyme set "${entry.name}" saved (${entry.enzymes.length} ${plural(entry.enzymes.length, { one: "enzyme", other: "enzymes" })}).`);
      this.emitSavedEnzymeSetsChange("save-set", nextSets);
      this.pendingDeleteSavedSetName = null;
      this.refreshSavedSetManager();
      this.commitSelectedEnzymeChange("save-set", () => {}, {
        emitWhenUnchanged: true,
        recompute: false,
        savedEnzymeSetName: entry.name,
      });
    });

    const savedSearchId = nextDigestControlId("saved-set-search");
    const savedListId = nextDigestControlId("saved-set-list");
    this.savedSetSearchInputEl = setsManager.createEl("input", {
      type: "search",
      placeholder: "Search saved sets…",
      cls: "molbio-digest-saved-set-search",
      attr: {
        id: savedSearchId,
        "aria-label": "Search saved enzyme sets",
        "aria-controls": savedListId,
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    this.savedSetSearchInputEl.addEventListener("input", () => {
      this.pendingDeleteSavedSetName = null;
      this.scheduleSavedSetManagerRefresh();
    });
    this.savedSetSearchInputEl.addEventListener("blur", () => clearObsidianTooltips());
    this.savedSetSearchInputEl.addEventListener("pointerleave", () => clearObsidianTooltips());

    this.savedSetListEl = setsManager.createDiv({
      cls: "molbio-digest-saved-set-list",
      attr: {
        id: savedListId,
        role: "list",
        "aria-labelledby": savedSearchId,
      },
    });
    this.refreshSavedSetManager();

    const customListId = nextDigestControlId("custom-enzyme-list");
    const customListHeadingId = nextDigestControlId("custom-enzyme-heading");
    const customManager = setsManager.createDiv({ cls: "molbio-digest-custom-enzyme-manager" });
    const customHeader = customManager.createDiv({ cls: "molbio-digest-custom-enzyme-header" });
    const customTitle = customHeader.createDiv({ cls: "molbio-digest-custom-enzyme-title" });
    customTitle.createSpan({
      text: "Custom enzymes",
      cls: "molbio-digest-custom-enzyme-heading",
      attr: { id: customListHeadingId },
    });
    customTitle.createSpan({ text: "Definitions available to saved sets and maps", cls: "molbio-digest-custom-enzyme-subtitle" });
    const customActions = customHeader.createDiv({ cls: "molbio-digest-custom-enzyme-actions" });
    const btnDefineEnzyme = createDigestToolbarButton(customActions, "Define enzyme", "plus");
    btnDefineEnzyme.addEventListener("click", () => {
      this.openCustomRestrictionEnzymeModal();
    });
    this.customEnzymeListEl = customManager.createDiv({
      cls: "molbio-digest-custom-enzyme-list",
      attr: {
        id: customListId,
        role: "list",
        "aria-labelledby": customListHeadingId,
      },
    });
    this.refreshCustomEnzymeManager();

    this.selectedEnzymeStripEl = section.createDiv({
      cls: "molbio-digest-selected-enzyme-strip",
      attr: {
        "aria-live": "polite",
      },
    });
    this.renderSelectedEnzymeStrip();

    // Keep the most common goal—finding a unique cutter—one click from the
    // main picker. Broader multi-enzyme operations live in Advanced below.
    const primaryQuickRow = section.createDiv({
      cls: "molbio-digest-quick-buttons molbio-digest-control-row molbio-digest-control-row--immediate",
    });
    const btnUnique = createDigestToolbarButton(primaryQuickRow, "Pick up to 5 unique cutters", "list-checks", "molbio-inline-action");
    btnUnique.addEventListener("click", () => {
      let picked = 0;
      this.commitSelectedEnzymeChange("quick-select", () => {
        this.selectedEnzymes.clear();
        for (const enz of this.allDigestEnzymes()) {
          if (picked < 5 && this.siteCount.get(enz.name) === 1) {
            this.selectedEnzymes.add(enz.name);
            picked++;
          }
        }
      });
      notify.ok(`Selected ${picked} unique cutter${picked === 1 ? "" : "s"}.`);
    });

    const btnClear = createDigestToolbarButton(primaryQuickRow, "Clear all", "x", "molbio-inline-action");
    btnClear.addEventListener("click", () => {
      this.commitSelectedEnzymeChange("clear", () => this.selectedEnzymes.clear());
    });

    // ── Secondary selection tools ─────────────────────────────────────────
    // Keep the default picker focused on direct enzyme picking. Bulk
    // selectors and N-cutter helpers stay available behind an explicit
    // disclosure.
    const toolsDetails = section.createEl("details", {
      cls: "molbio-digest-selection-tools",
    });
    const toolsSummary = toolsDetails.createEl("summary", {
      cls: "molbio-digest-selection-tools-summary",
    });
    const toolsIcon = toolsSummary.createSpan({ cls: "molbio-digest-button-icon", attr: { "aria-hidden": "true" } });
    setIcon(toolsIcon, "sliders-horizontal");
    toolsSummary.createSpan({ cls: "molbio-digest-button-label", text: "Selection tools" });
    const toolsMeta = toolsSummary.createSpan({
      cls: "molbio-digest-selection-tools-meta",
      text: "bulk select",
      attr: { "aria-hidden": "true" },
    });
    const toolsPanel = toolsDetails.createDiv({
      cls: "molbio-digest-selection-tools-panel",
    });
    toolsDetails.addEventListener("toggle", () => {
      toolsMeta.setText(toolsDetails.open ? "shown" : "bulk select");
    });

    // Quick-select buttons
    const quickRow = toolsPanel.createDiv({ cls: "molbio-digest-quick-buttons molbio-digest-control-row molbio-digest-control-row--primary" });


    const btnMcs = createDigestToolbarButton(quickRow, "Select visible MCS cutters", "scissors-line-dashed");
    btnMcs.addEventListener("click", () => {
      this.commitSelectedEnzymeChange("quick-select", () => {
        for (const enz of this.commonDigestEnzymes()) {
          if (MCS_ENZYMES.has(enz.name) && (this.siteCount.get(enz.name) ?? 0) > 0) {
            this.selectedEnzymes.add(enz.name);
          }
        }
      });
    });

    // ── Cut-count quick-select buttons ──────────────────────────────────────
    // This row is an ACTION — it ADDS every enzyme with the chosen cut
    // count to the selection. Worded "Select by cut count" so it doesn't read
    // like the "Show:" view-filter row below (which only hides/shows chips).
    const cutCountRow = toolsPanel.createDiv({ cls: "molbio-digest-quick-buttons molbio-digest-control-row molbio-digest-control-row--cut-count" });
    cutCountRow.createSpan({ text: "Select:", cls: "molbio-digest-cutcount-label" });
    for (const n of [2, 3, 4]) {
      const btn = createDigestToolbarButton(cutCountRow, `${n}-cutters`);
      btn.addEventListener("click", () => {
        this.commitSelectedEnzymeChange("quick-select", () => {
          for (const enz of this.allDigestEnzymes()) {
            if (this.siteCount.get(enz.name) === n) {
              this.selectedEnzymes.add(enz.name);
            }
          }
        });
      });
    }
    const btnAllCutters = createDigestToolbarButton(cutCountRow, "All cutters");
    btnAllCutters.addEventListener("click", () => {
      this.commitSelectedEnzymeChange("quick-select", () => {
        for (const enzyme of this.allDigestEnzymes()) {
          if ((this.siteCount.get(enzyme.name) ?? 0) > 0) this.selectedEnzymes.add(enzyme.name);
        }
      });
    });
    // Custom N-cutter input
    const customCutInput = cutCountRow.createEl("input", {
      type: "number",
      placeholder: "N",
      cls: "molbio-digest-cutcount-input",
      attr: {
        "aria-label": "Custom cut count",
        inputmode: "numeric",
      },
    });
    customCutInput.min = "1";
    customCutInput.max = "50";
    const customCutBtn = createDigestToolbarButton(cutCountRow, "Select", "plus");
    customCutBtn.addEventListener("click", () => {
      const n = parseInt(customCutInput.value, 10);
      if (!n || n < 1) return;
      this.commitSelectedEnzymeChange("quick-select", () => {
        for (const enz of this.allDigestEnzymes()) {
          if (this.siteCount.get(enz.name) === n) {
            this.selectedEnzymes.add(enz.name);
          }
        }
      });
    });

    // ── Chip visibility filter (show/hide by cut count) ─────────────────────
    // This row FILTERS which enzyme chips are visible (a pick-one view
    // toggle) — it never changes the selection. The `molbio-digest-filter-row`
    // class renders its options as ghost toggle-pills so it reads distinctly
    // from the filled action buttons of the "Select by cut count" row above.
    const filterRow = section.createDiv({ cls: "molbio-digest-quick-buttons molbio-digest-control-row molbio-digest-control-row--filter molbio-digest-filter-row" });
    filterRow.setAttribute("role", "group");
    filterRow.setAttribute("aria-label", "Show enzyme chips by cut count");
    const filterLabelId = nextDigestControlId("chip-filter-label");
    filterRow.setAttribute("aria-labelledby", filterLabelId);
    filterRow.createSpan({
      text: "Show:",
      cls: "molbio-digest-cutcount-label",
      attr: { id: filterLabelId },
    });
    type ChipFilter = "cutters" | "unique" | "multi" | "nocut";
    const filterBtns: Record<ChipFilter, HTMLButtonElement> = {
      cutters: createDigestToolbarButton(filterRow, "Cutters", undefined, "molbio-digest-filter-btn"),
      unique: createDigestToolbarButton(filterRow, "Unique", undefined, "molbio-digest-filter-btn"),
      multi: createDigestToolbarButton(filterRow, "2+ cuts", undefined, "molbio-digest-filter-btn"),
      nocut: createDigestToolbarButton(filterRow, "No sites", undefined, "molbio-digest-filter-btn"),
    };
    filterBtns[this.activeChipFilter].addClass("is-active");
    for (const [key, btn] of Object.entries(filterBtns) as Array<[ChipFilter, HTMLButtonElement]>) {
      btn.setAttribute("aria-pressed", String(key === this.activeChipFilter));
    }

    for (const [key, btn] of Object.entries(filterBtns) as Array<[ChipFilter, HTMLButtonElement]>) {
      btn.addEventListener("click", () => {
        this.activeChipFilter = key;
        for (const [candidateKey, b] of Object.entries(filterBtns) as Array<[ChipFilter, HTMLButtonElement]>) {
          b.removeClass("is-active");
          b.setAttribute("aria-pressed", String(candidateKey === this.activeChipFilter));
        }
        btn.addClass("is-active");
        this.applyChipVisibility();
      });
    }

    this.chipElements.clear();

    // ── Chip legend ────────────────────────────────────────────────────────
    const legend = section.createDiv({ cls: "molbio-digest-chip-legend" });
    const legendItems: [string, string][] = [
      ["molbio-digest-legend-swatch--unique", "Unique cutter"],
      ["molbio-digest-legend-swatch--multi", "Multiple sites"],
      ["molbio-digest-legend-swatch--nocut", "No sites"],
    ];
    for (const [cls, label] of legendItems) {
      const item = legend.createDiv({ cls: "molbio-digest-legend-item" });
      item.createDiv({ cls: `molbio-digest-legend-swatch ${cls}` });
      item.createSpan({ text: label });
    }

    // ── Tier 1: Common enzymes (sticky so chips stay visible while
    //    scrolling through gel/fragment results) ──────────────
    const chipsContainer = section.createDiv({ cls: "molbio-digest-chips-container" });
    this.commonEnzymesBand = chipsContainer;
    chipsContainer.createEl("p", { text: "Common enzymes", cls: "molbio-digest-tier-label" });
    // Filled only while a Show tab leaves no common enzyme; it sits in the list's empty box, out of flow, so nothing moves.
    this.commonEnzymesEmptyEl = chipsContainer.createDiv({ cls: "molbio-digest-tier-empty", attr: { role: "status" } });
    this.commonEnzymesGrid = chipsContainer.createDiv({ cls: "molbio-digest-enzyme-grid" });
    this.commonEnzymesGrid.setAttribute("role", "listbox");
    this.commonEnzymesGrid.setAttribute("aria-label", "Restriction enzymes");
    this.commonEnzymesGrid.setAttribute("aria-multiselectable", "true");
    this.buildChipGrid(this.commonEnzymesGrid, this.commonDigestEnzymes());
    setupRovingListboxNavigation(this.commonEnzymesGrid);

    // ── Tier 2: All enzymes (collapsible with filter) ──────────────────────
    const allSection = section.createDiv({ cls: "molbio-digest-all-enzymes-section" });

    // Collapsible header (details/summary pattern via manual toggle)
    const allHeader = allSection.createEl("button", {
      cls: "molbio-digest-all-enzymes-header",
      attr: { type: "button", "aria-expanded": "false" },
    });
    this.allEnzymesHeaderBtn = allHeader;
    allHeader.createSpan({ text: "All enzymes", cls: "molbio-digest-tier-label molbio-digest-tier-label--clickable" });
    allHeader.createSpan({ text: "\u203a", cls: "molbio-digest-toggle-indicator" });

    this.allEnzymesBody = allSection.createDiv({ cls: "molbio-digest-all-enzymes-body is-collapsed" });
    this.allEnzymesBody.id = nextDigestControlId("all-enzymes");
    allHeader.setAttribute("aria-controls", this.allEnzymesBody.id);

    allHeader.addEventListener("click", () => {
      const collapsed = this.allEnzymesBody.hasClass("is-collapsed");
      this.setAllEnzymesCollapsed(!collapsed);
      // Track manual expand/collapse so top-level search can restore it
      this.allEnzymesWasCollapsed = !collapsed;
      if (collapsed && this.innerFilterInput.value === "") {
        // Populate on first open
        this.cancelPendingAllEnzymesGridRefresh();
        this.refreshAllEnzymesGrid(this.allEnzymesGrid, "");
      } else if (collapsed && this.pendingAllEnzymesGridQuery !== null) {
        this.flushPendingAllEnzymesGridRefresh();
      }
    });

    // Filter input (hidden when top-level search is active)
    this.innerFilterInput = this.allEnzymesBody.createEl("input", {
      type: "text",
      placeholder: "Filter by name\u2026",
      cls: "molbio-digest-enzyme-filter",
      attr: {
        "aria-label": "Filter all enzymes by name",
        autocomplete: "off",
        spellcheck: "false",
      },
    });

    this.allEnzymesGrid = this.allEnzymesBody.createDiv({ cls: "molbio-digest-enzyme-grid molbio-digest-enzyme-grid--all" });
    this.allEnzymesGrid.setAttribute("role", "listbox");
    this.allEnzymesGrid.setAttribute("aria-label", "All restriction enzymes");
    this.allEnzymesGrid.setAttribute("aria-multiselectable", "true");
    setupRovingListboxNavigation(this.allEnzymesGrid);

    this.innerFilterInput.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (!ev.isComposing && ["ArrowDown", "Enter", "Tab"].includes(ev.key)) {
        this.flushPendingAllEnzymesGridRefresh();
      }
    });
    this.innerFilterInput.addEventListener("input", () => {
      this.updateEnzymeSearchEmptyStatus(this.innerFilterInput.value);
      this.scheduleAllEnzymesGridRefresh(this.innerFilterInput.value);
    });

    // Progressive disclosure: keep search, selected enzymes,
    // the unique-cutter path, and direct chip picking on the first surface.
    // Reusable sets/custom definitions and bulk selectors stay under Advanced.
    // Substrate methylation remains visible because it changes the products.
    const advanced = section.createEl("details", {
      cls: "molbio-digest-advanced",
    });
    this.advancedPickerEl = advanced;
    const advancedSummary = advanced.createEl("summary", {
      cls: "molbio-digest-advanced-summary",
    });
    advancedSummary.addEventListener("click", () => { this.advancedDisclosureHandled = true; });
    const advancedIcon = advancedSummary.createSpan({
      cls: "molbio-digest-button-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(advancedIcon, "settings-2");
    advancedSummary.createSpan({ text: "Advanced" });
    advancedSummary.createSpan({
      cls: "molbio-digest-advanced-meta",
      text: "methylation, saved sets, bulk selection",
    });
    const advancedPanel = advanced.createDiv({ cls: "molbio-digest-advanced-panel" });
    advancedPanel.appendChild(methylationControl);
    advancedPanel.appendChild(toolsDetails);
    if (this.savedSetManagerEl) advancedPanel.appendChild(this.savedSetManagerEl);
  }

  private setAllEnzymesCollapsed(collapsed: boolean): void {
    this.allEnzymesBody.toggleClass("is-collapsed", collapsed);
    this.allEnzymesHeaderBtn.setAttribute("aria-expanded", String(!collapsed));
  }

  private enzymeMatchesActiveFilter(name: string): boolean {
    const count = this.siteCount.get(name) ?? 0;
    if (this.activeChipFilter === "cutters") return this.mayCut(name);
    if (this.activeChipFilter === "unique") return count === 1;
    if (this.activeChipFilter === "multi") return count >= 2;
    if (this.activeChipFilter === "nocut") return !this.mayCut(name);
    return true;
  }

  /**
   * Single source of truth for chip visibility: a chip is shown only
   * if it satisfies both the name search and the cut-count filter.
   */
  private applyChipVisibility(): void {
    const q = this.currentChipQuery;
    for (const [name, chip] of this.chipElements) {
      const matchesSearch = q === "" || chip.getAttribute("aria-label")?.toLowerCase().includes(q) || chip.dataset.recognition?.includes(q);
      const matchesFilter = this.enzymeMatchesActiveFilter(name);
      const selected = this.selectedEnzymes.has(name);
      const shouldShow = selected || (matchesSearch && matchesFilter);
      if (chip.hidden === shouldShow) {
        chip.toggleAttribute("hidden", !shouldShow);
        chip.style.display = shouldShow ? "" : "none";
      }
    }
    const exact = this.digestEnzymeResolver()(q);
    const noSite = exact ? !this.mayCut(exact.name) : false;
    const exactChip = exact ? this.chipElements.get(exact.name) : undefined;
    const hidden = exact
      ? (exactChip
          ? exactChip.hidden
          : (!this.selectedEnzymes.has(exact.name) && !this.enzymeMatchesActiveFilter(exact.name)))
      : false;
    // The line under the search speaks about an enzyme typed in full; its height is reserved in the stylesheet while a
    // search is typed, so it takes no room when it appears.
    const statusShown = !!exact && (noSite || hidden);
    // A search that matches no common enzyme leaves no header over an empty list. A Show tab or a search that leaves
    // none keeps the band and its height, and a line in the empty list says why, so typing or switching tabs moves
    // nothing. That line stays empty when the one under the search already explains the enzyme typed in full.
    if (this.commonEnzymesBand) {
      let anyCommon = false;
      let anyCommonCatalogMatch = false;
      if (this.commonEnzymesGrid) {
        const children = this.commonEnzymesGrid.children;
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i] as HTMLElement;
          if (child.getAttribute("role") !== "option") continue;
          if (!child.hidden) anyCommon = true;
          if (q !== "" && !anyCommonCatalogMatch) {
            if (child.getAttribute("aria-label")?.toLowerCase().includes(q) || child.dataset.recognition?.includes(q)) {
              anyCommonCatalogMatch = true;
            }
          }
          if (anyCommon && (q === "" || anyCommonCatalogMatch)) break;
        }
      }
      const hideBand = !anyCommon && q !== "" && !anyCommonCatalogMatch;
      this.commonEnzymesBand.hidden = hideBand;
      this.commonEnzymesBand.style.display = hideBand ? "none" : "";
      this.commonEnzymesEmptyEl?.setText(anyCommon || hideBand || statusShown ? ""
        : digestCommonEmptyText(this.activeChipFilter, this.currentChipQueryText));
    }
    // Hand each grid's tab stop to a chip the filter left visible, so Tab
    // from the search lands on the enzyme the user typed.
    if (this.commonEnzymesGrid) setupRovingListboxNavigation(this.commonEnzymesGrid);
    if (this.allEnzymesGrid) setupRovingListboxNavigation(this.allEnzymesGrid);
    if (exact && this.enzymeSearchEmptyEl) {
      this.enzymeSearchEmptyEl.hidden = !statusShown;
      // The sentence stays in the line while the line is invisible (an enzyme that shows, a Show tab that lets it
      // through), so a dialog narrow enough to wrap it holds the same height with the sentence and without it.
      this.enzymeSearchEmptyEl.setText(exact.digestUnavailableReason ?? (noSite ? `${exact.name} has no site in this sequence.`
        : `${exact.name} is hidden by the cut-count filter.`));
    }
  }

  /** Enzyme chips that cut and are shown: the common grid first, then All enzymes. */
  private visibleEnzymeChips(): HTMLElement[] {
    return [this.commonEnzymesGrid, this.allEnzymesGrid].flatMap((grid) => grid
      ? Array.from(grid.querySelectorAll<HTMLElement>('[role="option"]')).filter((chip) =>
        chip.getAttribute("aria-disabled") !== "true" && !chip.hidden && chip.style.display !== "none"
        && !chip.closest(".is-collapsed"))
      : []);
  }

  private clearEnzymeSearch(): void {
    const search = this.contentEl.querySelector<HTMLInputElement>(".molbio-digest-search");
    if (!search?.value) return;
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    search.focus();
  }

  /**
   * Build (or rebuild) the chip grid inside the "All enzymes" panel, filtered
   * by `query`. Only enzymes NOT in COMMON_ENZYMES are shown (to avoid
   * duplicating the common section above).
   *
   * Uses IntersectionObserver-based lazy materialization instead of
   * creating all 696 chips up front. ~50 chips are created initially; more
   * are appended as the grid is scrolled into view.
   */
  private cancelPendingAllEnzymesGridRefresh(): void {
    if (this.allEnzymesGridRefreshTimer !== null) {
      clearTimeout(this.allEnzymesGridRefreshTimer);
      this.allEnzymesGridRefreshTimer = null;
    }
    this.pendingAllEnzymesGridQuery = null;
  }

  private cancelPendingEnzymeSearchWork(): void {
    this.cancelPendingAllEnzymesGridRefresh();
    if (this.savedSetSearchTimer !== null) {
      clearTimeout(this.savedSetSearchTimer);
      this.savedSetSearchTimer = null;
    }
  }

  private scheduleSavedSetManagerRefresh(): void {
    if (this.savedSetSearchTimer !== null) clearTimeout(this.savedSetSearchTimer);
    this.savedSetSearchTimer = setTimeout(() => {
      this.savedSetSearchTimer = null;
      this.refreshSavedSetManager();
    }, 75);
  }

  private scheduleAllEnzymesGridRefresh(query: string): void {
    this.pendingAllEnzymesGridQuery = query;
    if (this.allEnzymesGridRefreshTimer !== null) clearTimeout(this.allEnzymesGridRefreshTimer);
    this.allEnzymesGridRefreshTimer = setTimeout(() => {
      this.flushPendingAllEnzymesGridRefresh();
    }, 75);
  }

  private flushPendingAllEnzymesGridRefresh(): void {
    if (this.allEnzymesGridRefreshTimer !== null) {
      clearTimeout(this.allEnzymesGridRefreshTimer);
      this.allEnzymesGridRefreshTimer = null;
    }
    if (this.pendingAllEnzymesGridQuery === null || !this.allEnzymesGrid) return;
    const query = this.pendingAllEnzymesGridQuery;
    this.pendingAllEnzymesGridQuery = null;
    this.refreshAllEnzymesGrid(this.allEnzymesGrid, query);
    if (this.virtualEnzymeData.length === 0 && this.currentChipQuery !== "") {
      this.applyChipVisibility();
    }
  }

  private updateEnzymeSearchEmptyStatus(query: string): { allEnzymes: Enzyme[]; matches: Enzyme[]; nonCommonMatches: Enzyme[] } {
    const q = query.trim().toLowerCase();
    const allEnzymes = this.allDigestEnzymes();
    const matches = allEnzymes.filter((enzyme) => q === "" || enzyme.name.toLowerCase().includes(q) || enzyme.recognition.toLowerCase().includes(q));
    if (this.enzymeSearchEmptyEl) {
      const missing = q !== "" && matches.length === 0;
      this.enzymeSearchEmptyEl.hidden = !missing;
      // Sau3AI shares GATC recognition with these database entries. Only
      // suggest entries available in this picker; this is not methylation equivalence.
      const alternatives = q === "sau3ai"
        ? ["MboI", "DpnII"].filter((name) => allEnzymes.some((enzyme) => enzyme.name === name)) : [];
      this.enzymeSearchEmptyEl.setText(missing ? `No enzyme named ${query.trim()}.${alternatives.length
        ? ` Try an isoschizomer such as ${alternatives.join(" or ")}.` : ""}` : "");
    }
    const commonNames = new Set(this.commonDigestEnzymes().map((e) => e.name));
    return {
      allEnzymes,
      matches,
      nonCommonMatches: matches.filter((e) => !commonNames.has(e.name)),
    };
  }

  private refreshAllEnzymesGrid(grid: HTMLElement, query: string): void {
    if (this.allEnzymesGridRefreshTimer !== null && grid === this.allEnzymesGrid) {
      this.cancelPendingAllEnzymesGridRefresh();
    }
    // Disconnect any prior observer and remove old sentinel.
    if (this.virtualObserver) {
      this.virtualObserver.disconnect();
      this.virtualObserver = null;
    }
    if (this.virtualSentinel) {
      this.virtualSentinel.remove();
      this.virtualSentinel = null;
    }

    // Drop the outgoing grid from the visibility/selection index. Leaving
    // it there retains the detached chips and their listeners across filters.
    for (const [name, chip] of this.chipElements) {
      if (chip.parentElement === grid) this.chipElements.delete(name);
    }
    grid.empty();
    const { nonCommonMatches } = this.updateEnzymeSearchEmptyStatus(query);
    this.virtualEnzymeData = nonCommonMatches;
    this.virtualizedCount = 0;

    if (this.virtualEnzymeData.length === 0) return;

    // Materialize the first batch immediately.
    this.materializeNextBatch(grid);

    // If there are more, wire up IntersectionObserver to load on scroll.
    if (this.virtualizedCount < this.virtualEnzymeData.length) {
      this.virtualSentinel = grid.createDiv({ cls: "molbio-digest-virtual-sentinel" });
      if (typeof IntersectionObserver !== "undefined") {
        this.virtualObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) {
                this.materializeNextBatch(grid);
                if (this.virtualizedCount >= this.virtualEnzymeData.length) {
                  this.virtualObserver?.disconnect();
                  this.virtualObserver = null;
                  this.virtualSentinel?.remove();
                  this.virtualSentinel = null;
                }
              }
            }
          },
          { root: grid.closest(".molbio-digest-all-enzymes-body") ?? null, rootMargin: "100px" },
        );
        this.virtualObserver.observe(this.virtualSentinel);
      } else {
        // Fallback: render all chips synchronously if IntersectionObserver is unavailable.
        this.materializeNextBatch(grid, this.virtualEnzymeData.length);
      }
    }
  }

  /** Materialize the next batch of chips from virtualEnzymeData into grid. */
  private materializeNextBatch(grid: HTMLElement, count: number = DigestModal.VIRTUAL_BATCH): void {
    const end = Math.min(
      this.virtualizedCount + count,
      this.virtualEnzymeData.length,
    );
    const slice = this.virtualEnzymeData.slice(this.virtualizedCount, end);
    // Insert before sentinel if it exists.
    this.buildChipGrid(grid, slice, this.virtualSentinel ?? undefined);
    this.virtualizedCount = end;
    setupRovingListboxNavigation(grid);
    // Chips materialized lazily on scroll must honor the active
    // search + cut-count filter too.
    this.applyChipVisibility();
  }

  /**
   * Render a set of enzyme chips into `grid`, wiring up click handlers.
   * If `insertBefore` is provided, chips are inserted before that element
   * (used for the virtual scroll sentinel).
   */
  private buildChipGrid(grid: HTMLElement, enzymes: Enzyme[], insertBefore?: HTMLElement): void {
    const fragment = grid.ownerDocument.createDocumentFragment();
    for (const enz of enzymes) {
      const count = this.siteCount.get(enz.name) ?? 0;
      const uncertain = this.uncertainCount?.get(enz.name) ?? 0;
      const blocked = this.blockedCount?.get(enz.name) ?? 0;
      const selectable = this.mayCut(enz.name);
      // Create chip via a temporary detached container so we batch insertion.
      const chip = createDiv({ cls: "molbio-digest-enzyme-chip" });
      fragment.appendChild(chip);

      if (!selectable) {
        chip.addClass("is-nocut");
      } else if (count === 1 && !uncertain) {
        chip.addClass("is-unique");
      }
      chip.dataset.siteCount = String(count);
      if (blocked) chip.dataset.blockedCount = String(blocked);
      if (enz.digestUnavailableReason) chip.addClass("is-recognition-only");

      const isSelected = this.selectedEnzymes.has(enz.name);
      if (isSelected) {
        chip.addClass("is-selected");
      }

      chip.dataset.recognition = enz.recognition.toLowerCase();
      chip.setAttribute("role", "option");
      chip.setAttribute("aria-label", `${enz.name} ${enz.recognition}${enz.digestUnavailableReason ? `; recognition only; ${enz.digestUnavailableReason}` : ""}`);
      chip.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (!selectable) {
        chip.setAttribute("aria-disabled", "true");
      } else {
        chip.setAttribute("tabindex", "0");
      }

      chip.createSpan({ cls: "molbio-digest-chip-name", text: enz.name });
      chip.createSpan({
        cls: "molbio-digest-chip-reco",
        text: enz.recognition,
      });
      chip.createSpan({
        cls: "molbio-digest-chip-count",
        text: enz.digestUnavailableReason ? "Recognition only" : digestChipCountText(count, uncertain, blocked),
      });

      // Obsidian keeps tooltip chrome outside the moving chip grid.
      chip.addEventListener("pointerenter", () => {
        clearObsidianTooltips();
        if (this._lastHoveredChip && this._lastHoveredChip !== chip) {
          this._lastHoveredChip.dispatchEvent(
            new PointerEvent("pointerleave", { bubbles: false, cancelable: false }),
          );
        }
        this._lastHoveredChip = chip;
      });
      chip.addEventListener("pointerleave", () => {
        if (this._lastHoveredChip === chip) this._lastHoveredChip = null;
        clearObsidianTooltips();
      });

      if (selectable) {
        const toggleChip = () => {
          this.commitSelectedEnzymeChange("chip-toggle", () => {
            if (this.selectedEnzymes.has(enz.name)) {
              this.selectedEnzymes.delete(enz.name);
            } else {
              this.selectedEnzymes.add(enz.name);
            }
          });
          // Double digests are the normal case: keep the chip grid open after
          // a pick until the user clicks Done, without expanding Advanced.
          if (this.selectedEnzymes.size > 0 && !this.contentEl.classList.contains("is-editing-digest-selection")) {
            this.setDigestSelectionEditing(true, false);
          }
        };
        chip.addEventListener("click", toggleChip);
        chip.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            toggleChip();
            if (ev.key === "Enter" && this.selectedEnzymes.has(enz.name)) this.clearEnzymeSearch();
          }
        });
      }

      this.chipElements.set(enz.name, chip);
    }
    if (insertBefore) {
      grid.insertBefore(fragment, insertBefore);
    } else {
      grid.appendChild(fragment);
    }
  }

  private selectedEnzymeNames(): string[] {
    return [...this.selectedEnzymes].sort((a, b) => a.localeCompare(b));
  }

  private formatEnzymeNamePreview(rawNames: readonly string[], limit = 8, maxChars = 92): string {
    const names = this.canonicalDigestEnzymeNames(rawNames);
    if (names.length === 0) return "No recognized enzymes";
    const full = names.join(", ");
    if (names.length <= limit && full.length <= maxChars) return full;

    const visible: string[] = [];
    for (const name of names) {
      if (visible.length >= limit) break;
      const remaining = names.length - visible.length - 1;
      const candidate = [...visible, name].join(", ");
      const suffix = remaining > 0 ? `, +${remaining} more` : "";
      if (visible.length > 0 && candidate.length + suffix.length > maxChars) break;
      visible.push(name);
    }
    if (visible.length === 0) visible.push(names[0]);
    const hidden = names.length - visible.length;
    return hidden > 0 ? `${visible.join(", ")}, +${hidden} more` : visible.join(", ");
  }

  /**
   * A preselected digest opens on its results with the picker folded behind
   * Change, which hides the search box: keyboard focus starts on Change.
   */
  protected initialFocusFallback(): HTMLElement | null {
    return this.selectedEnzymeStripEl?.querySelector<HTMLButtonElement>(".molbio-digest-selected-enzyme-edit") ?? null;
  }

  private setDigestSelectionEditing(enabled: boolean, revealAdvanced = true): void {
    clearObsidianTooltips();
    this.contentEl.toggleClass("is-editing-digest-selection", enabled);
    if (enabled) {
      if (revealAdvanced) this.advancedPickerEl?.setAttribute("open", "");
    } else {
      this.advancedPickerEl?.removeAttribute("open");
    }
    const button = this.selectedEnzymeStripEl?.querySelector<HTMLButtonElement>(".molbio-digest-selected-enzyme-edit");
    button?.setAttribute("aria-expanded", enabled ? "true" : "false");
    button?.setText(enabled ? "Hide enzyme list" : "Change");
    this.syncPickerCover();
  }

  /**
   * Stacked frame (up to 880 px, the 520 px digest included): the picker sits above
   * the result, so it can cover it. The stylesheet sets --molbio-digest-folds in
   * that range only; it is the layout switch, and the measured fit below decides
   * whether to fold.
   */
  private pickerFoldsForResult(): boolean {
    const view = this.contentEl.ownerDocument.defaultView;
    return view?.getComputedStyle(this.contentEl).getPropertyValue("--molbio-digest-folds").trim() === "1";
  }

  /**
   * True when the open picker leaves the fragment table below the footer (the
   * table's bottom in scroll coordinates is past the visible height). Sets
   * is-result-covered, which hides Save and Export in the stylesheet.
   */
  private syncPickerCover(): boolean {
    const { contentEl } = this;
    const table = contentEl.querySelector(".molbio-digest-fragment-table");
    const covered = !!table && contentEl.classList.contains("is-editing-digest-selection") && this.pickerFoldsForResult()
      && table.getBoundingClientRect().bottom - contentEl.getBoundingClientRect().top + contentEl.scrollTop > contentEl.clientHeight;
    contentEl.toggleClass("is-result-covered", covered);
    return covered;
  }

  /**
   * A result that appears while the open picker leaves it below the footer
   * closes the picker, so the result and its Save are on screen together. When
   * both fit, the picker stays open. Change opens it again with the selection
   * kept. Focus on a control that folds away moves to Change.
   */
  private foldPickerForResult(): void {
    const { contentEl } = this;
    if (!this.syncPickerCover()) return;
    const held = contentEl.querySelector(".molbio-digest-picker-section")?.contains(contentEl.ownerDocument.activeElement) === true;
    this.setDigestSelectionEditing(false);
    contentEl.scrollTop = 0;
    if (held) this.selectedEnzymeStripEl?.querySelector<HTMLButtonElement>(".molbio-digest-selected-enzyme-edit")?.focus({ preventScroll: true });
  }

  /**
   * Runs the fit check again when the dialog gets smaller. Growth is skipped: opening
   * the picker grows a dialog that is sized by its content, and Change must stay open.
   * A larger window does not reopen a folded picker.
   */
  private observePickerFit(): void {
    const Observer = this.contentEl.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const size = () => this.contentEl.getBoundingClientRect();
    let last = size();
    this.pickerFitObserver = new Observer(() => {
      const now = size();
      const smaller = now.width < last.width || now.height < last.height;
      last = now;
      if (smaller) this.foldPickerForResult();
      else this.syncPickerCover();
    });
    this.pickerFitObserver.observe(this.contentEl);
  }

  private renderSelectedEnzymeStrip(): void {
    const strip = this.selectedEnzymeStripEl;
    if (!strip) return;
    strip.empty();

    const names = this.selectedEnzymeNames();
    strip.dataset.selectedEnzymes = names.join(",");
    strip.dataset.selectedEnzymeCount = String(names.length);
    if (this.activeSavedEnzymeSetName) {
      strip.dataset.savedSetName = this.activeSavedEnzymeSetName;
    } else {
      delete strip.dataset.savedSetName;
    }
    strip.toggleClass("is-empty", names.length === 0);

    const header = strip.createDiv({ cls: "molbio-digest-selected-enzyme-strip-header" });
    const countText = names.length === 0 ? "No enzymes selected" : `${names.length} enzyme${names.length === 1 ? "" : "s"} selected`;
    // The count is the title; a saved set takes the title and the count moves beside it.
    if (names.length > 0) header.createSpan({
      cls: "molbio-digest-selected-enzyme-strip-title",
      text: this.activeSavedEnzymeSetName ? `In use: ${this.activeSavedEnzymeSetName}` : countText,
    });
    if (names.length === 0 || this.activeSavedEnzymeSetName) header.createSpan({
      cls: "molbio-digest-selected-enzyme-strip-count",
      text: countText,
    });
    const editButton = header.createEl("button", {
      cls: "molbio-digest-selected-enzyme-edit molbio-inline-action",
      text: this.contentEl.classList.contains("is-editing-digest-selection") ? "Hide enzyme list" : "Change",
      attr: {
        type: "button",
        "aria-expanded": this.contentEl.classList.contains("is-editing-digest-selection") ? "true" : "false",
      },
    });
    editButton.addEventListener("click", () => {
      this.setDigestSelectionEditing(!this.contentEl.classList.contains("is-editing-digest-selection"));
    });

    if (names.length === 0) return;

    const customNames = new Set(this.customRestrictionDefinitions().map((definition) => definition.name.toLowerCase()));
    const enzymesByName = new Map(this.allDigestEnzymes().map((enzyme) => [enzyme.name, enzyme] as const));
    const previewLimit = 8;
    const previewText = this.formatEnzymeNamePreview(names, previewLimit, 84);
    const fullPreviewText = names.join(", ");
    const fullListId = nextDigestControlId("selected-enzyme-list");
    strip.createDiv({
      cls: "molbio-digest-selected-enzyme-preview",
      text: previewText,
      attr: {
        "data-truncated": previewText !== fullPreviewText ? "true" : "false",
        "aria-describedby": fullListId,
      },
    });
    strip.createSpan({
      cls: "molbio-sr-only molbio-digest-selected-enzyme-full-list",
      text: `Selected enzymes: ${fullPreviewText}`,
      attr: { id: fullListId },
    });
    const list = strip.createDiv({
      cls: "molbio-digest-selected-enzyme-token-list",
      attr: { role: "list" },
    });
    const visibleNames = names.slice(0, previewLimit);
    for (const name of visibleNames) {
      const enzyme = enzymesByName.get(name);
      const token = list.createDiv({
        cls: "molbio-digest-selected-enzyme-token",
        attr: {
          role: "listitem",
          "data-enzyme": name,
          "data-custom": customNames.has(name.toLowerCase()) ? "true" : "false",
        },
      });
      token.createSpan({ cls: "molbio-digest-selected-enzyme-token-name", text: name });
      if (enzyme?.recognition) {
        token.createSpan({ cls: "molbio-digest-selected-enzyme-token-reco", text: enzyme.recognition });
      }
    }
    if (names.length > visibleNames.length) {
      list.createDiv({
        cls: "molbio-digest-selected-enzyme-token molbio-digest-selected-enzyme-token--more",
        text: `+${names.length - visibleNames.length} more`,
        attr: {
          role: "listitem",
          "aria-label": `${names.length - visibleNames.length} additional selected enzymes`,
        },
      });
    }
  }

  private inspectSavedEnzymeSets(): ReturnType<typeof inspectSavedEnzymeSets> {
    const plugin = this.digestPlugin();
    return inspectSavedEnzymeSets(plugin?.settings?.savedEnzymeSets, this.digestEnzymeResolver());
  }

  /** Keep unresolved persisted sets intact while valid sets are edited. */
  private invalidSavedEnzymeSets(
    resolveEnzyme: RestrictionEnzymeNameResolver = this.digestEnzymeResolver(),
  ): SavedRestrictionEnzymeSet[] {
    const plugin = this.digestPlugin();
    const raw = plugin?.settings?.savedEnzymeSets;
    const inspection = inspectSavedEnzymeSets(raw, resolveEnzyme);
    const issueNames = new Set(inspection.issues.map((issue) => issue.name.toLowerCase()));
    return sanitizeSavedEnzymeSets(raw, resolveEnzyme)
      .filter((set) => issueNames.has(set.name.toLowerCase()));
  }

  private getSavedEnzymeSets(): SavedRestrictionEnzymeSet[] {
    return this.inspectSavedEnzymeSets().sets;
  }

  private surfaceUnknownDigestEnzymes(names: readonly string[], context: string): void {
    const fresh = names.filter((name) => {
      const key = name.trim().toLowerCase();
      if (!key || this.surfacedUnknownEnzymeWarnings.has(key)) return false;
      this.surfacedUnknownEnzymeWarnings.add(key);
      return true;
    });
    if (fresh.length === 0) return;
    notify.warn(`Unknown restriction enzyme${fresh.length === 1 ? "" : "s"} in ${context}: ${fresh.join(", ")}. Those names were not selected.`);
  }

  private openCustomRestrictionEnzymeModal(original?: CustomRestrictionEnzymeDefinition): void {
    const plugin = this.digestPlugin();
    if (!plugin?.settings || !plugin.saveSettings) {
      notify.warn("MolBio settings are unavailable.");
      return;
    }
    new CustomRestrictionEnzymeModal(this.app, this.customRestrictionDefinitions(), async (definition) => {
      await this.saveCustomRestrictionEnzymeDefinition(definition, original);
    }, original).open();
  }

  private async saveCustomRestrictionEnzymeDefinition(definition: CustomRestrictionEnzymeDefinition, original?: CustomRestrictionEnzymeDefinition): Promise<void> {
    const plugin = this.digestPlugin();
    if (!plugin?.settings || !plugin.saveSettings) {
      throw new Error("MolBio settings are unavailable.");
    }
    const existing = this.customRestrictionDefinitions();
    const nextDefinitions = updatedCustomDefinitions(existing, definition, original);
    const resolveEnzyme = restrictionEnzymeNameResolver(nextDefinitions);
    await saveDigestLibraryChanges(plugin, {
      customRestrictionEnzymes: nextDefinitions,
      savedEnzymeSets: sanitizeSavedEnzymeSets(plugin.settings.savedEnzymeSets, resolveEnzyme),
    });
    notify.ok(`Restriction enzyme "${definition.name}" saved.`);
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT, {
      detail: {
        enzymes: nextDefinitions.map((entry) => entry.name),
        added: definition.name,
        filePath: this.file.path,
      },
    }));
    await this.refreshDigestEnzymeCatalog(definition.name);
  }

  private async refreshDigestEnzymeCatalog(
    preselectName?: string,
    options: DigestCatalogRefreshOptions = {},
  ): Promise<void> {
    const generation = ++this.digestScanGeneration;
    // A methylation/catalog change also supersedes any detached preview now,
    // before the replacement scan finishes and calls recompute().
    this.digestRenderGeneration = (this.digestRenderGeneration ?? 0) + 1;
    this.cancelDigestRenderFrame();
    const previousSiteCount = new Map(this.siteCount);
    const previousSiteCache = new Map<string, RestrictionSite[]>();
    for (const [name, sites] of this.siteCache) {
      previousSiteCache.set(name, [...sites]);
    }
    const previousPrecomputeDone = this.precomputeDone;
    const scanMethylationContext = this.methylationContext;
    this.precomputeDone = false;

    let snapshot: DigestSiteSnapshot;
    try {
      snapshot = await this.precomputeSiteCounts(scanMethylationContext);
    } catch (error) {
      // A newer retry/refresh owns the UI now, or close invalidated this scan.
      // In either case this completion must be silent and mutation-free.
      if (!this.isCurrentDigestScan(generation)) return;

      this.siteCount = previousSiteCount;
      this.siteCache = previousSiteCache;
      this.precomputeDone = previousPrecomputeDone;
      if (options.rollbackMethylationContext) {
        this.methylationContext = options.rollbackMethylationContext;
      }
      // The DOM was deliberately left untouched while scanning. Reconcile its
      // selected state and preview against the restored cache/context.
      this.syncChipStates();
      this.renderSelectedEnzymeStrip();
      this.recompute();
      throw error;
    }

    if (!this.isCurrentDigestScan(generation)) return;
    this.commitSiteSnapshot(snapshot);
    const preselection = preselectName
      ? resolveDigestEnzymeNames([preselectName], this.digestEnzymeResolver())
      : { names: [], unknownNames: [] };
    this.surfaceUnknownDigestEnzymes(preselection.unknownNames, "digest refresh");
    const canonical = preselection.names[0];
    let selectionChanged = false;
    if (canonical && this.mayCut(canonical) && !this.selectedEnzymes.has(canonical)) {
      this.selectedEnzymes.add(canonical);
      this.activeSavedEnzymeSetName = null;
      selectionChanged = true;
    }
    this.chipElements.clear();
    if (this.commonEnzymesGrid) {
      this.commonEnzymesGrid.empty();
      this.buildChipGrid(this.commonEnzymesGrid, this.commonDigestEnzymes());
      setupRovingListboxNavigation(this.commonEnzymesGrid);
    }
    if (this.allEnzymesGrid && this.innerFilterInput) {
      this.refreshAllEnzymesGrid(this.allEnzymesGrid, this.innerFilterInput.value || this.currentChipQuery);
    }
    this.refreshSavedSetManager();
    this.refreshCustomEnzymeManager();
    this.syncChipStates();
    if (selectionChanged) this.emitSelectedEnzymesChange("custom-enzyme");
    this.recompute();
  }

  private savedSetRow(setName: string): HTMLElement | undefined {
    const rows = this.savedSetListEl ? Array.from(this.savedSetListEl.querySelectorAll<HTMLElement>(".molbio-digest-saved-set-row")) : [];
    return rows.find((candidate) => candidate.dataset.savedSetName === setName);
  }

  private refocusSavedSetUseButton(setName: string): void {
    const rowButton = this.savedSetRow(setName)?.querySelector<HTMLButtonElement>(".molbio-digest-saved-set-row-actions button");
    // With results showing, Use collapses the picker that holds this list, so
    // the set's button is hidden; the strip's Change button reopens it.
    const target = rowButton && rowButton.getClientRects().length > 0
      ? rowButton
      : this.selectedEnzymeStripEl?.querySelector<HTMLButtonElement>(".molbio-digest-selected-enzyme-edit") ?? rowButton;
    target?.focus();
  }


  private refreshSavedSetManager(): void {
    if (this.savedSetSearchTimer !== null) {
      clearTimeout(this.savedSetSearchTimer);
      this.savedSetSearchTimer = null;
    }
    const listEl = this.savedSetListEl;
    if (!listEl) return;
    listEl.empty();

    const query = this.savedSetSearchInputEl?.value.trim().toLowerCase() ?? "";
    const inspection = this.inspectSavedEnzymeSets();
    const sets = inspection.sets;
    for (const issue of inspection.issues) {
      const issueEl = listEl.createDiv({
        cls: "mod-warning molbio-digest-saved-set-issue",
        attr: { role: "alert" },
      });
      issueEl.createEl("strong", { text: `Saved set "${issue.name}" was not loaded.` });
      issueEl.createSpan({ text: ` Unknown enzyme${issue.unknownEnzymes.length === 1 ? "" : "s"}: ${issue.unknownEnzymes.join(", ")}.` });
    }
    const visibleSets = query
      ? sets.filter((set) => `${set.name} ${set.enzymes.join(" ")}`.toLowerCase().includes(query))
      : sets;
    const activeKey = this.activeSavedEnzymeSetName?.toLowerCase() ?? null;
    const orderedVisibleSets = !query && activeKey
      ? [
        ...visibleSets.filter((set) => set.name.toLowerCase() === activeKey),
        ...visibleSets.filter((set) => set.name.toLowerCase() !== activeKey),
      ]
      : visibleSets;

    if (sets.length === 0) {
      const empty = listEl.createDiv({
        cls: "molbio-digest-saved-set-empty",
        attr: { role: "status" },
      });
      empty.createSpan({ text: "No saved sets." });
      empty.createEl("small", { text: "Select enzymes, then save the current panel." });
      return;
    }

    if (visibleSets.length === 0) {
      const empty = listEl.createDiv({
        cls: "molbio-digest-saved-set-empty",
        attr: { role: "status" },
      });
      empty.createSpan({ text: "No matching saved sets." });
      empty.createEl("small", { text: "Search by set name or enzyme name." });
      return;
    }

    for (const set of orderedVisibleSets) {
      const row = listEl.createDiv({
        cls: "molbio-digest-saved-set-row",
        attr: {
          role: "listitem",
          "data-saved-set-name": set.name,
          "data-saved-set-order": String(sets.indexOf(set)),
        },
      });
      const isActive = this.activeSavedEnzymeSetName?.toLowerCase() === set.name.toLowerCase();
      row.toggleClass("is-active", Boolean(isActive));

      const body = row.createDiv({ cls: "molbio-digest-saved-set-row-body" });
      const main = body.createDiv({ cls: "molbio-digest-saved-set-row-main" });
      main.createSpan({ text: set.name, cls: "molbio-digest-saved-set-row-name" });
      main.createSpan({
        text: `${set.enzymes.length} ${set.enzymes.length === 1 ? "enzyme" : "enzymes"}`,
        cls: "molbio-digest-saved-set-row-count",
      });
      body.createSpan({
        text: this.formatEnzymeNamePreview(set.enzymes),
        cls: "molbio-digest-saved-set-row-preview",
      });

      const actions = row.createDiv({ cls: "molbio-digest-saved-set-row-actions" });
      const useBtn = createDigestToolbarButton(actions, isActive ? "In use" : "Use", "check");
      setDigestButtonActionContext(
        useBtn,
        `${isActive ? "Saved enzyme set in use" : "Use saved enzyme set"} ${set.name}`,
        `saved enzyme set ${set.name}`,
      );
      useBtn.toggleClass("is-active", Boolean(isActive));
      useBtn.addEventListener("click", () => {
        this.pendingDeleteSavedSetName = null;
        this.setDigestSelectionEditing(false);
        this.commitSelectedEnzymeChange("load-set", () => {
          this.selectedEnzymes.clear();
          for (const name of this.canonicalDigestEnzymeNames(set.enzymes)) this.selectedEnzymes.add(name);
        }, { savedEnzymeSetName: set.name });
        // The pressed button can be hidden or rebuilt now, and focus would fall
        // to the page, where Escape no longer closes the dialog.
        this.refocusSavedSetUseButton(set.name);
      });

      const deleteBtn = createDigestToolbarButton(actions, "Delete", "trash-2", "molbio-digest-toolbar-btn--danger");
      setDigestButtonActionContext(deleteBtn, `Prepare to delete saved enzyme set ${set.name}`, `saved enzyme set ${set.name}`);
      deleteBtn.addEventListener("click", () => {
        this.pendingDeleteSavedSetName = set.name;
        this.refreshSavedSetManager();
        this.savedSetRow(set.name)?.querySelector<HTMLButtonElement>(".molbio-digest-saved-set-confirm-actions button:last-child")?.focus();
      });

      if (this.pendingDeleteSavedSetName?.toLowerCase() === set.name.toLowerCase()) {
        const confirm = row.createDiv({ cls: "molbio-digest-saved-set-confirm" });
        confirm.createSpan({
          text: `Delete "${set.name}"? ${this.formatEnzymeNamePreview(set.enzymes)}`,
          cls: "molbio-digest-saved-set-confirm-copy",
        });
        const confirmActions = confirm.createDiv({ cls: "molbio-digest-saved-set-confirm-actions" });
        const confirmBtn = createDigestToolbarButton(confirmActions, "Delete set", "trash-2", "molbio-digest-toolbar-btn--danger");
        setDigestButtonActionContext(confirmBtn, `Delete saved enzyme set ${set.name}`, `saved enzyme set ${set.name}`);
        bindLibraryAction(confirmBtn, "Delete saved set", () => this.deleteSavedEnzymeSetByName(set.name));
        const cancelBtn = createDigestToolbarButton(confirmActions, "Cancel", "x");
        setDigestButtonActionContext(cancelBtn, `Cancel deleting saved enzyme set ${set.name}`, `deleting saved enzyme set ${set.name}`);
        cancelBtn.addEventListener("click", () => {
          this.pendingDeleteSavedSetName = null;
          this.refreshSavedSetManager();
          this.savedSetRow(set.name)?.querySelector<HTMLButtonElement>(".molbio-digest-saved-set-row-actions button:last-child")?.focus();
        });
      }
    }
  }

  private refreshCustomEnzymeManager(): void {
    const listEl = this.customEnzymeListEl;
    if (!listEl) return;
    listEl.empty();

    const definitions = this.customRestrictionDefinitions();
    if (definitions.length === 0) {
      const empty = listEl.createDiv({
        cls: "molbio-digest-custom-enzyme-empty",
        attr: { role: "status" },
      });
      empty.createSpan({ text: "No custom enzymes" });
      empty.createEl("small", { text: "Define custom enzymes, then include them in saved digest sets." });
      return;
    }

    for (const definition of definitions) {
      const isConfirmingDelete = this.pendingDeleteCustomEnzymeName?.toLowerCase() === definition.name.toLowerCase();
      const impactedSets = isConfirmingDelete
        ? this.getSavedEnzymeSets()
          .filter((set) => set.enzymes.some((enzyme) => enzyme.toLowerCase() === definition.name.toLowerCase()))
        : [];
      const row = listEl.createDiv({
        cls: "molbio-digest-custom-enzyme-row",
        attr: {
          role: "listitem",
          "data-enzyme": definition.name,
          "data-custom-enzyme": definition.name,
        },
      });

      const body = row.createDiv({ cls: "molbio-digest-custom-enzyme-row-body" });
      const main = body.createDiv({ cls: "molbio-digest-custom-enzyme-row-main" });
      main.createSpan({ text: definition.name, cls: "molbio-digest-custom-enzyme-row-name" });
      main.createSpan({
        text: this.formatCustomEnzymeChemistry(definition),
        cls: "molbio-digest-custom-enzyme-row-chemistry",
      });
      body.createSpan({
        text: isConfirmingDelete
          ? impactedSets.length > 0
            ? `Delete "${definition.name}"? Removed from ${impactedSets.length} saved set${impactedSets.length === 1 ? "" : "s"}.`
            : `Delete "${definition.name}"?`
          : definition.typeIIs
            ? `${definition.recognition} · cuts top ${formatDigestSignedOffset(definition.typeIIs.topCutOffset ?? definition.typeIIs.cutOffset)} · bottom ${formatDigestSignedOffset(definition.typeIIs.bottomCutOffset ?? (definition.typeIIs.overhangSide === "5prime" ? definition.typeIIs.cutOffset + definition.typeIIs.overhangLength : definition.typeIIs.cutOffset - definition.typeIIs.overhangLength))} from motif`
            : definition.recognition,
        cls: isConfirmingDelete
          ? "molbio-digest-custom-enzyme-confirm-copy"
          : "molbio-digest-custom-enzyme-row-preview",
      });

      const actions = row.createDiv({
        cls: isConfirmingDelete
          ? "molbio-digest-custom-enzyme-row-actions molbio-digest-custom-enzyme-confirm"
          : "molbio-digest-custom-enzyme-row-actions",
      });
      if (isConfirmingDelete) {
        const confirmBtn = createDigestToolbarButton(actions, "Delete enzyme", "trash-2", "molbio-digest-toolbar-btn--danger");
        setDigestButtonActionContext(confirmBtn, `Delete custom restriction enzyme ${definition.name}`, `custom restriction enzyme ${definition.name}`);
        bindLibraryAction(confirmBtn, "Delete custom enzyme", () => this.deleteCustomRestrictionEnzymeByName(definition.name));
        const cancelBtn = createDigestToolbarButton(actions, "Cancel", "x");
        setDigestButtonActionContext(cancelBtn, `Cancel deleting custom restriction enzyme ${definition.name}`, `deleting custom restriction enzyme ${definition.name}`);
        cancelBtn.addEventListener("click", () => {
          this.pendingDeleteCustomEnzymeName = null;
          this.refreshCustomEnzymeManager();
        });
      } else {
        createDigestToolbarButton(actions, "Edit", "pencil").addEventListener("click", () => this.openCustomRestrictionEnzymeModal(definition));
        const selectBtn = createDigestToolbarButton(actions, "Select", "check");
        setDigestButtonActionContext(selectBtn, `Select custom restriction enzyme ${definition.name}`, `custom restriction enzyme ${definition.name}`);
        selectBtn.addEventListener("click", () => {
          this.pendingDeleteCustomEnzymeName = null;
          this.commitSelectedEnzymeChange("custom-enzyme", () => {
            this.selectedEnzymes.add(definition.name);
          }, { savedEnzymeSetName: null });
        });

        const deleteBtn = createDigestToolbarButton(actions, "Delete", "trash-2", "molbio-digest-toolbar-btn--danger");
        setDigestButtonActionContext(deleteBtn, `Prepare to delete custom restriction enzyme ${definition.name}`, `custom restriction enzyme ${definition.name}`);
        deleteBtn.addEventListener("click", () => {
          this.pendingDeleteCustomEnzymeName = definition.name;
          this.pendingDeleteSavedSetName = null;
          this.refreshCustomEnzymeManager();
        });
      }
    }
  }

  private formatCustomEnzymeChemistry(definition: CustomRestrictionEnzymeDefinition): string {
    if (definition.typeIIs) {
      return `Type IIS · ${definition.typeIIs.overhangLength} bp ${definition.typeIIs.overhangSide === "3prime" ? "3'" : "5'"} sticky`;
    }
    if (definition.overhang === 0) return "blunt";
    return `${Math.abs(definition.overhang)} bp ${definition.overhang < 0 ? "3'" : "5'"} sticky`;
  }

  private async deleteCustomRestrictionEnzymeByName(name: string): Promise<void> {
    const plugin = this.digestPlugin();
    if (!plugin?.settings || !plugin.saveSettings) return;

    const definitions = this.customRestrictionDefinitions();
    const target = definitions.find((definition) => definition.name.toLowerCase() === name.toLowerCase());
    if (!target) {
      notify.warn(`Unknown custom enzyme: ${name}`);
      this.pendingDeleteCustomEnzymeName = null;
      this.refreshCustomEnzymeManager();
      return;
    }

    const nextDefinitions = sanitizeCustomRestrictionEnzymes(
      definitions.filter((definition) => definition.name.toLowerCase() !== target.name.toLowerCase()),
    );
    const oldSets = this.getSavedEnzymeSets();
    const invalidSets = this.invalidSavedEnzymeSets();
    const affectedSetCount = oldSets
      .filter((set) => set.enzymes.some((enzyme) => enzyme.toLowerCase() === target.name.toLowerCase()))
      .length;
    const nextResolver = restrictionEnzymeNameResolver(nextDefinitions);
    // This is an intentional destructive edit of the deleted custom token.
    // Remove that token before sanitizing; ordinary unresolved names are kept
    // by the persistence sanitizer so unrelated source data remains repairable.
    const oldSetsWithoutDeletedEnzyme = oldSets
      .map((set) => ({
        ...set,
        enzymes: set.enzymes.filter((enzyme) => enzyme.toLowerCase() !== target.name.toLowerCase()),
      }))
      .filter((set) => set.enzymes.length > 0);
    const nextSets = sanitizeSavedEnzymeSets(oldSetsWithoutDeletedEnzyme, nextResolver);

    await saveDigestLibraryChanges(plugin, {
      customRestrictionEnzymes: nextDefinitions,
      // Preserve unrelated invalid sets, including one named like the removed item.
      savedEnzymeSets: [...nextSets, ...invalidSets],
    });

    const selectionChanged = this.selectedEnzymes.delete(target.name);
    if (selectionChanged || affectedSetCount > 0) this.activeSavedEnzymeSetName = null;
    if (selectionChanged) this.renderSelectedEnzymeStrip();
    this.pendingDeleteCustomEnzymeName = null;
    this.pendingDeleteSavedSetName = null;
    notify.ok(
      affectedSetCount > 0
        ? `Restriction enzyme "${target.name}" deleted and removed from ${affectedSetCount} saved set${affectedSetCount === 1 ? "" : "s"}.`
        : `Restriction enzyme "${target.name}" deleted.`,
    );
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT, {
      detail: {
        enzymes: nextDefinitions.map((entry) => entry.name),
        removed: target.name,
        filePath: this.file.path,
      },
    }));
    this.emitSavedEnzymeSetsChange("delete-set", nextSets);
    try {
      await this.refreshDigestEnzymeCatalog();
    } catch (error) {
      notify.warn(`Restriction enzyme "${target.name}" was saved as deleted, but the digest panel could not rescan: ` +
        `${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (selectionChanged) this.emitSelectedEnzymesChange("custom-enzyme");
  }

  private async deleteSavedEnzymeSetByName(name: string): Promise<void> {
    const plugin = this.digestPlugin();
    if (!plugin?.settings || !plugin.saveSettings) return;
    const resolveEnzyme = this.digestEnzymeResolver();
    const sets = sanitizeSavedEnzymeSets(plugin.settings.savedEnzymeSets, resolveEnzyme);
    if (sets.length === 0) {
      notify.warn("No saved sets.");
      return;
    }
    const deleted = deleteSavedEnzymeSet(sets, name, resolveEnzyme);
    if (!deleted.ok) {
      notify.warn(deleted.message);
      return;
    }
    await saveDigestLibraryChanges(plugin, { savedEnzymeSets: deleted.sets });
    notify.ok(`Enzyme set "${deleted.deleted.name}" deleted.`);
    this.pendingDeleteSavedSetName = null;
    this.emitSavedEnzymeSetsChange("delete-set", deleted.sets);
    this.refreshSavedSetManager();
    if (this.activeSavedEnzymeSetName?.toLowerCase() === deleted.deleted.name.toLowerCase()) {
      this.commitSelectedEnzymeChange("delete-set", () => {}, {
        emitWhenUnchanged: true,
        recompute: false,
        savedEnzymeSetName: null,
      });
    }
  }

	  private commitSelectedEnzymeChange(
	    reason: DigestSelectedEnzymesChangeReason,
	    mutate: () => void,
	    opts: { sync?: boolean; recompute?: boolean; emitWhenUnchanged?: boolean; savedEnzymeSetName?: string | null } = {},
	  ): void {
	    clearObsidianTooltips();
	    const before = this.selectedEnzymeNames().join("\0");
    const beforeSavedSetName = this.activeSavedEnzymeSetName ?? "";
    mutate();
    this.activeSavedEnzymeSetName = opts.savedEnzymeSetName?.trim() || null;
    const afterNames = this.selectedEnzymeNames();
    const changed = before !== afterNames.join("\0") || beforeSavedSetName !== (this.activeSavedEnzymeSetName ?? "");
    if (opts.sync !== false) this.syncChipStates();
    this.renderSelectedEnzymeStrip();
    this.syncSavedSetSelect();
    if (changed || opts.emitWhenUnchanged === true) {
      this.emitSelectedEnzymesChange(reason);
    }
    if (opts.recompute !== false) this.recompute();
  }

  private emitSelectedEnzymesChange(reason: DigestSelectedEnzymesChangeReason): void {
    const change: DigestSelectedEnzymesChange = {
      enzymes: this.selectedEnzymeNames(),
      reason,
      filePath: this.file.path,
    };
    if (this.activeSavedEnzymeSetName) {
      change.savedEnzymeSetName = this.activeSavedEnzymeSetName;
    }
    this.onSelectedEnzymesChange?.(change);
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT, { detail: change }));
  }

  private syncSavedSetSelect(): void {
    const list = this.savedSetListEl;
    if (!list) return;
    const active = this.activeSavedEnzymeSetName?.toLowerCase() ?? null;
    const rows = Array.from(list.querySelectorAll<HTMLElement>(".molbio-digest-saved-set-row"));
    for (const row of rows) {
      const selected = Boolean(active && row.dataset.savedSetName?.toLowerCase() === active);
      if (row.classList.contains("is-active") === selected) continue;
      row.toggleClass("is-active", selected);
      const useButton = row.querySelector<HTMLButtonElement>(".molbio-digest-saved-set-row-actions button");
      if (useButton) {
        useButton.toggleClass("is-active", selected);
        const label = useButton.querySelector(".molbio-digest-button-label");
        if (label) label.textContent = selected ? "In use" : "Use";
        setDigestButtonActionContext(
          useButton,
          `${selected ? "Saved enzyme set in use" : "Use saved enzyme set"} ${row.dataset.savedSetName}`,
          `saved enzyme set ${row.dataset.savedSetName}`,
        );
      }
    }
    const ordered = [...rows].sort((a, b) => {
      const aActive = active && a.dataset.savedSetName?.toLowerCase() === active ? 0 : 1;
      const bActive = active && b.dataset.savedSetName?.toLowerCase() === active ? 0 : 1;
      return aActive - bActive
        || Number(a.dataset.savedSetOrder) - Number(b.dataset.savedSetOrder);
    });
    if (ordered.some((row, index) => row !== rows[index])) {
      // One native move instead of removing/reinserting each connected row.
      // Keep warning/empty content and the existing buttons/listeners intact.
      const otherNodes = Array.from(list.childNodes).filter((node) => !rows.includes(node as HTMLElement));
      list.replaceChildren(...otherNodes, ...ordered);
    }
  }

  private emitSavedEnzymeSetsChange(
    reason: DigestSavedEnzymeSetsChangeReason,
    sets: readonly SavedRestrictionEnzymeSet[],
  ): void {
    const change: DigestSavedEnzymeSetsChange = { sets, reason, filePath: this.file.path };
    this.onSavedEnzymeSetsChange?.(change);
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, { detail: change }));
  }

  private syncChipStates(): void {
    for (const [name, chip] of this.chipElements) {
      const selected = this.selectedEnzymes.has(name);
      if (chip.classList.contains("is-selected") !== selected) {
        chip.toggleClass("is-selected", selected);
        chip.setAttribute("aria-selected", selected ? "true" : "false");
      }
    }
    this.applyChipVisibility();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Cache-based digest — avoids re-scanning on every chip toggle
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Compute a digest result from pre-cached site arrays, bypassing the
   * `findRestrictionSites` scan entirely. Only called when all selected
   * enzymes have entries in `this.siteCache` (populated by precomputeSiteCounts).
   */
  private simulateDigestFromCache(enzymes: Enzyme[]): import("../plasmid/digest").DigestResult {
    const sites: import("../plasmid/restrict").RestrictionSite[] = [];
    for (const enz of enzymes) {
      const cached = this.siteCache.get(enz.name);
      if (cached) {
        for (const s of cached) sites.push(s);
      }
    }
    return simulateDigestFromRestrictionSites(
      this.plasmid,
      { enzymes, methylationContext: this.methylationContext, hostMethylation: this.hostMethylation },
      sites,
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Live recompute
  // ──────────────────────────────────────────────────────────────────────────

  private recompute(): void {
    rememberDigestForLigation(this.file, []);
    const renderGeneration = ++this.digestRenderGeneration;
    this.cancelDigestRenderFrame();
    this.closeFragmentActionMenu();
    // Enzyme changes produce a new fragment set. Biological roles must be
    // assigned again rather than carried onto fragments with new boundaries.
    this.ligationRoleSelection = { backboneKey: null, insertKey: null };
    const enzymes = this.selectedDigestEnzymes();
    if (this.savePathHint) {
      const stem = digestResultFileStem({ sourceName: this.plasmid.name, enzymes }, "digest");
      this.savePathHint.setText(enzymes.length ? `Saves to: ${findUnusedVaultPath(this.app, `${configuredReportFolder(this.app)}/${stem}.report.md`)}` : "");
    }
    this.setDigestLigate(null, enzymes.length ? undefined : DIGEST_LIGATE_NEEDS_TWO);
    // Gate the export footer on selection: with no enzymes there
    // are no fragments to copy / CSV / gel, so disable those actions rather than
    // letting a click fall through to an after-the-fact warning. The Close
    // button (.molbio-modal-footer-close) is a separate node and stays enabled.
    if (this.footerActionsEl) {
      // Keep the prominent inline explanation as the single source of truth.
      // Disabled buttons reference it with aria-describedby instead of native
      // title tooltips (which this modal intentionally avoids).
      const noEnzymes = enzymes.length === 0;
      this.footerActionsEl
        .querySelectorAll<HTMLButtonElement>("button.molbio-modal-footer-action")
        .forEach((btn) => {
          btn.disabled = noEnzymes;
          // Obsidian button display rules override [hidden]. Visibility also
          // reserves the same footer footprint before the first digest.
          btn.style.visibility = noEnzymes ? "hidden" : "";
          if (noEnzymes) {
            btn.setAttribute("aria-describedby", this.summaryEl.id);
          } else {
            btn.removeAttribute("aria-describedby");
          }
        });
    }
    this.contentEl.toggleClass("has-digest-results", enzymes.length > 0);
    if (enzymes.length === 0) this.setDigestSelectionEditing(false);

    const targets = [this.summaryEl, this.cutLocationsEl, this.gelEl, this.tableEl];
    const section = this.tableEl.closest<HTMLElement>(".molbio-digest-result-section");
    if (enzymes.length === 0) {
      if (section) section.style.removeProperty("min-height");
      for (const target of targets) target.empty();
      this.setDigestPreviewPending(false);
      this.gelEl.toggleClass("is-empty", false);
      this.gelEl.toggleClass("is-placeholder", true);
      for (const target of [this.summaryEl, this.cutLocationsEl, this.tableEl]) target.toggleClass("is-empty", true);
      this.gelEl.setText("Select enzymes to preview fragments and gel");
      this.hasRenderedDigestPreview = true;
      return;
    }

    // The old results reserve their height until the atomic swap.
    // Reading the dirty bulk table here forces its entire layout in the input task.
    this.setDigestPreviewPending(true);

    try {
      // Use cached site arrays when available (avoids re-scanning the
      // full sequence on every chip toggle). Falls back to simulateDigest only
      // for enzymes whose sites aren't in the cache (shouldn't happen after
      // precomputeSiteCounts completes, but safe fallback).
      const resultKey = JSON.stringify([this.methylationContext, this.hostMethylation, enzymes.map((enzyme) => enzyme.name)]);
      const resultCache = this.digestResultCache ?? (this.digestResultCache = new Map());
      let result = resultCache.get(resultKey);
      if (!result) {
        if (this.plasmid.length > 20_000) {
          void this.computeLargeDigestPreview(targets, enzymes, resultKey, renderGeneration);
          return;
        }
        result = this.precomputeDone && enzymes.every((e) => this.siteCache.has(e.name))
          ? this.simulateDigestFromCache(enzymes)
          : simulateDigest(this.plasmid, {
              enzymes,
              methylationContext: this.methylationContext,
              hostMethylation: this.hostMethylation,
            });
        if (resultCache.size >= 24) resultCache.delete(resultCache.keys().next().value!);
        resultCache.set(resultKey, result);
      }
      const { fragments, cutCount, warnings } = result;
      if (this.plasmid.length > 20_000 || fragments.length > 40 || enzymes.length > 16) {
        void this.buildBulkDigestPreview(targets, enzymes, result, renderGeneration);
        return;
      }
      // Reusing this digest in ligation is a convenience; it never fails the preview.
      try {
        rememberDigestForLigation(this.file, fragments.map((fragment, index) => this.preloadedDigestFragment(fragment, index)));
      } catch {
        rememberDigestForLigation(this.file, []);
      }
      const renderPreview = (): void => {
        try {
          // Build into detached hosts. No live result is removed until every part
          // of the next preview is ready, and all four are committed before paint.
          const detached = targets.map((target) => target.cloneNode(false) as HTMLElement);
          [this.summaryEl, this.cutLocationsEl, this.gelEl, this.tableEl] = detached;
          try {
            for (const target of detached) target.toggleClass("is-empty", false);
            this.gelEl.toggleClass("is-placeholder", false);
            this.renderDigestSummary(cutCount, fragments.length, warnings, this.summaryEl, result.blockedSites, enzymes);
            this.renderCutLocations(enzymes);
            this.renderGel(fragments, enzymes);
            this.renderTable(fragments, enzymes);
          } finally {
            [this.summaryEl, this.cutLocationsEl, this.gelEl, this.tableEl] = targets;
          }
          const scrollTop = this.contentEl.scrollTop;
          targets.forEach((target, index) => {
            target.className = detached[index].className;
            target.replaceChildren(...Array.from(detached[index].childNodes));
          });
          this.observeGelLadderLabels();
          this.contentEl.scrollTop = scrollTop;
          this.setDigestPreviewPending(false);
          this.hasRenderedDigestPreview = true;
          this.foldPickerForResult();
          this.growForPreselectedCutOnce();
          this.scrollPreselectedCutRowIntoView();
        } catch {
          this.failDigestPreview();
        }
      };
      if (!this.hasRenderedDigestPreview) {
        renderPreview();
        return;
      }
      const run = (): void => {
        this.digestRenderFrame = null;
        this.digestRenderTimeout = null;
        if (renderGeneration === this.digestRenderGeneration) renderPreview();
      };
      if (typeof requestAnimationFrame === "function") this.digestRenderFrame = requestAnimationFrame(run);
      else this.digestRenderTimeout = window.setTimeout(run, 0);
    } catch {
      this.failDigestPreview();
    }
  }

  private failDigestPreview(): void {
    this.setDigestPreviewPending(false, true);
    this.summaryEl.toggleClass("is-empty", false);
    this.summaryEl.setText("Preview failed. ");
    const retry = this.summaryEl.createEl("button", { text: "Try again.", attr: { type: "button" } });
    retry.addEventListener("click", () => this.recompute());
  }

  private setDigestPreviewPending(pending: boolean, stale = false): void {
    // Retain the old table in place, but prevent stale fragment actions.
    for (const target of [this.summaryEl, this.cutLocationsEl, this.gelEl, this.tableEl]) {
      target.toggleClass("is-pending", pending);
      target.inert = pending || (stale && target !== this.summaryEl);
      if (pending) target.setAttribute("aria-busy", "true");
      else target.removeAttribute("aria-busy");
    }
    this.footerActionsEl?.querySelectorAll<HTMLButtonElement>("button.molbio-modal-footer-action")
      .forEach((button) => { button.disabled = pending || stale || this.selectedEnzymes.size === 0; });
    // Ligate and its reason show only while a digest result is on screen; a pending preview keeps the last state.
    // Visibility keeps the footer's footprint.
    if (!pending) this.digestLigateShown = !stale && this.selectedEnzymes.size > 0;
    this.syncDigestLigateShown();
    // The button lives in the footer, outside contentEl: a second pending preview reuses it rather than leaving a stray Cancel.
    if (pending && !this.cancelDigestPreviewButton?.isConnected) {
      this.cancelDigestPreviewButton = document.createElement("button");
      this.cancelDigestPreviewButton.textContent = "Cancel";
      this.cancelDigestPreviewButton.className = "molbio-digest-cancel-preview";
      this.cancelDigestPreviewButton.type = "button";
      this.cancelDigestPreviewButton.setAttribute("aria-label", "Cancel digest preview");
      (this.footerActionsEl ?? this.contentEl).appendChild(this.cancelDigestPreviewButton);
      this.cancelDigestPreviewButton.addEventListener("click", () => {
        this.digestRenderGeneration += 1;
        this.cancelDigestRenderFrame();
        this.setDigestPreviewPending(false, true);
        this.summaryEl.setText("Preview cancelled. ");
        const retry = this.summaryEl.createEl("button", { text: "Try again", attr: { type: "button" } });
        retry.addEventListener("click", () => this.recompute());
      });
    } else if (!pending) {
      this.cancelDigestPreviewButton?.remove();
      this.cancelDigestPreviewButton = null;
    }
  }

  private async computeLargeDigestPreview(
    targets: HTMLElement[], enzymes: Enzyme[], key: string, generation: number,
  ): Promise<void> {
    const current = (): boolean => generation === this.digestRenderGeneration;
    try {
      const sites = this.precomputeDone && enzymes.every((enzyme) => this.siteCache.has(enzyme.name))
        ? enzymes.flatMap((enzyme) => this.siteCache.get(enzyme.name)!)
        : await findRestrictionSitesAsync(this.plasmid.sequence ?? "", enzymes, this.plasmid.topology, {
          methylationContext: this.methylationContext, hostMethylation: this.hostMethylation,
        });
      if (!current()) return;
      let result: import("../plasmid/digest").DigestResult | undefined;
      const steps = simulateDigestFromRestrictionSitesSteps(this.plasmid, {
        enzymes, methylationContext: this.methylationContext, hostMethylation: this.hostMethylation,
      }, sites);
      function* compute(): Generator<void> { result = yield* steps; }
      if (!await this.runDigestBuild(compute(), current) || !current() || !result) return;
      if (this.digestResultCache.size >= 24) this.digestResultCache.delete(this.digestResultCache.keys().next().value!);
      this.digestResultCache.set(key, result);
      await this.buildBulkDigestPreview(targets, enzymes, result, generation);
    } catch {
      if (current()) this.failDigestPreview();
    }
  }

  private fitGelLadderLabels(): void {
    const svg = this.gelEl?.querySelector<SVGSVGElement>(".molbio-digest-gel-svg");
    // Dense gels already use height-bounded, packed labels in viewBox units.
    // Never trigger layout of a bulk result just to refine those labels.
    if (!svg?.isConnected || svg.dataset.skipLabelMeasurement === "true") return;
    const bounds = svg.getBoundingClientRect();
    if (!bounds.height) return;
    const capacity = Math.floor(bounds.height / 15);
    const labels = Array.from(svg.querySelectorAll<SVGTextElement>(".molbio-digest-gel-ladder-label"));
    if (labels.length > capacity) return;
    // Read every box before writing visibility: interleaving reads and writes
    // invalidates SVG layout for each label, even with only seven ladder labels.
    const boxes = labels.map((label) => label.getBoundingClientRect());
    let previousBottom = bounds.top;
    labels.forEach((label, index) => {
      const box = boxes[index];
      // Every ladder label keeps 4 px clear of the one above it; one that cannot is hidden, never moved off its band.
      const hidden = box.top < previousBottom + 4 || box.bottom > bounds.bottom || box.left < bounds.left || box.right > bounds.right;
      setDigestLadderLabelHidden(label, hidden);
      if (!hidden) previousBottom = box.bottom;
    });
  }

  /** The results column's gel box from the stylesheet (`--molbio-digest-gel-fit: <width> <height>` in px), or null where the dialog stacks. */
  private digestGelColumnFit(): { width: number; height: number } | null {
    // Read the live grid: while a preview is built into detached hosts, this.gelEl is one of them.
    const grid = this.contentEl?.querySelector<HTMLElement>(".molbio-digest-result-grid");
    const view = grid?.ownerDocument.defaultView;
    if (!grid || !view || !grid.isConnected) return null;
    const [width, height] = view.getComputedStyle(grid).getPropertyValue("--molbio-digest-gel-fit").trim().split(/\s+/).map(Number);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  private observeGelLadderLabels(): void {
    this.gelLabelObserver?.disconnect();
    this.gelLabelObserver = null;
    const svg = this.gelEl.querySelector<SVGSVGElement>(".molbio-digest-gel-svg");
    if (!svg || svg.dataset.skipLabelMeasurement === "true") return;
    // ResizeObserver runs after layout and before paint, so fitting a newly
    // published small gel does not synchronously lay out the old bulk table.
    const Observer = this.gelEl.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    this.gelLabelObserver = new Observer(() => {
      this.gelLabelObserver?.disconnect();
      this.gelLabelObserver = null;
      if (svg.isConnected && this.gelEl.contains(svg)) this.fitGelLadderLabels();
    });
    this.gelLabelObserver.observe(svg);
  }

  private async runDigestBuild(steps: Iterator<void>, current: () => boolean): Promise<boolean> {
    const options = this.digestRenderOptions ?? {};
    const now = options.now ?? (() => performance.now());
    const yieldToMainThread = options.yieldToMainThread ?? (() => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
    // Yield before construction so already queued input runs first.
    await yieldToMainThread();
    while (current()) {
      const start = now();
      let done = false;
      // Also cap units per slice: a fast clock must not create a large DOM batch.
      for (let units = 0; units < 4 && current(); units++) {
        done = Boolean(steps.next().done);
        if (done || now() - start >= (options.sliceBudgetMs ?? 8)) break;
      }
      options.onTaskDuration?.(now() - start);
      if (done) return current();
      await yieldToMainThread();
    }
    steps.return?.();
    return false;
  }

  private async buildBulkDigestPreview(
    targets: HTMLElement[], enzymes: Enzyme[],
    result: import("../plasmid/digest").DigestResult, generation: number,
  ): Promise<void> {
    const current = (): boolean => generation === this.digestRenderGeneration;
    const detached = targets.map((target) => target.cloneNode(false) as HTMLElement);
    const [summary, cuts, gel, table] = detached;
    const modal = this;
    function* build(): Generator<void> {
      for (const target of detached) target.toggleClass("is-empty", false);
      gel.toggleClass("is-placeholder", false);
      yield* modal.buildDigestSummary(result.cutCount, result.fragments.length, result.warnings, summary, result.blockedSites, enzymes);
      yield* modal.buildCutLocations(enzymes, cuts);
      yield* modal.buildGel(result.fragments, gel, enzymes);
      yield* modal.buildTable(result.fragments, enzymes, table);
      // Ligation receives the complete set, independently of the visible rows.
      try {
        const preloads: PreloadedFragment[] = [];
        const enzymeNames = enzymes.map((enzyme) => enzyme.name);
        for (let index = 0; index < result.fragments.length; index++) {
          preloads.push(modal.preloadedDigestFragment(result.fragments[index], index, enzymeNames));
          if (index % 16 === 15) yield;
        }
        if (current()) rememberDigestForLigation(modal.file, preloads);
      } catch {
        if (current()) rememberDigestForLigation(modal.file, []);
      }
    }
    try {
      if (!await this.runDigestBuild(build(), current) || !current()) return;
      if (this.plasmid.length > 20_000
        && !await this.runDigestBuild(this.detachDigestChoices(targets[3]), current)) return;
      const scrollTop = this.contentEl.scrollTop;
      targets.forEach((target, index) => {
        target.className = detached[index].className;
        target.replaceChildren(...Array.from(detached[index].childNodes));
      });
      if (this.contentEl.scrollTop !== scrollTop) {
        this.contentEl.scrollTop = scrollTop;
      }
      if (this.plasmid.length > 20_000) {
        const scrollAfterSwap = this.contentEl.scrollTop;
        let userScrolled = false;
        const onScroll = (): void => {
          if (this.contentEl.scrollTop !== scrollAfterSwap) userScrolled = true;
        };
        this.contentEl.addEventListener("scroll", onScroll, { passive: true });
        try {
          if (!await this.runDigestBuild(this.attachDigestChoices(targets[3]), current)) return;
        } finally {
          this.contentEl.removeEventListener("scroll", onScroll);
        }
        // Only restore the pre-swap scroll offset if the browser clamped it
        // while choices were hidden and the user did not scroll during the yield.
        if (!userScrolled && this.contentEl.scrollTop === scrollAfterSwap && scrollAfterSwap !== scrollTop) {
          this.contentEl.scrollTop = scrollTop;
        }
      }
      this.linkDigestGelAndFragmentRows();
      this.setDigestPreviewPending(false);
      this.hasRenderedDigestPreview = true;
      this.foldPickerForResult();
      this.growForPreselectedCutOnce();
      this.scrollPreselectedCutRowIntoView();
    } catch {
      if (current()) this.failDigestPreview();
    }
  }

  private cancelDigestRenderFrame(): void {
    if (this.digestRenderFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.digestRenderFrame);
    }
    if (this.digestRenderTimeout !== null) window.clearTimeout(this.digestRenderTimeout);
    this.digestRenderFrame = null;
    this.digestRenderTimeout = null;
  }

  private async logDigestExport(path: string, snapshot: DigestSaveSnapshot): Promise<void> {
    const reportPath = this.digestReports.get(snapshot.key)?.path;
    const report = reportPath ? this.app.vault.getAbstractFileByPath(reportPath) : null;
    if (!(report instanceof TFile)) throw new Error("The digest report is unavailable.");
    await logActivity(this.app, report, "digest", `Exported ${path.split("/").pop()}`, "user", {
      operationId: "digest",
      sourceRevision: this.resultSourceRevision,
      inputReferences: [snapshot.sourceRevision.path],
      outputNotePath: path,
      artifactPaths: [path],
      resultStatus: "succeeded",
    });
    await this.refreshLigationSourceAfterActivity(snapshot);
  }

  /** Activity changes note bytes, but must never relabel fragments from a
   * different molecule or enzyme selection as current. Compare the original
   * parsed annotations too; freshly captured feature IDs can be generated. */
  private async refreshLigationSourceAfterActivity(snapshot: DigestSaveSnapshot): Promise<void> {
    const previous = this.ligationSourceSnapshot;
    if (!previous) return;
    try {
      const current = await captureVaultPlasmidSource(this.app, previous.path);
      const before = parsePlasmidBlock(extractFirstPlasmidBlock(previous.source) ?? "");
      const after = parsePlasmidBlock(extractFirstPlasmidBlock(current.source) ?? "");
      if (current.id !== previous.id || !before.ok || !after.ok
        || JSON.stringify(before.plasmid) !== JSON.stringify(after.plasmid)
        || snapshot.key !== this.digestResultKeyFor(this.selectedDigestEnzymes())) {
        throw new Error("Digest inputs changed.");
      }
      this.ligationSourceSnapshot = current;
      const enzymeNames = snapshot.enzymes.map((enzyme) => enzyme.name);
      rememberDigestForLigation(this.file, snapshot.digest.fragments.map((fragment, index) =>
        this.preloadedDigestFragment(fragment, index, enzymeNames)));
    } catch {
      this.ligationSourceSnapshot = null;
      rememberDigestForLigation(this.file, []);
    }
  }

  private renderDigestSummary(
    cutCount: number,
    fragmentCount: number,
    warnings: readonly string[] = [],
    summary = this.summaryEl,
    blockedSites: import("../plasmid/digest").DigestResult["blockedSites"] = [],
    enzymes: readonly Enzyme[] = this.selectedDigestEnzymes(),
  ): void {
    for (const _ of this.buildDigestSummary(cutCount, fragmentCount, warnings, summary, blockedSites, enzymes)) { /* small preview */ }
  }

  private *buildDigestSummary(
    cutCount: number, fragmentCount: number, warnings: readonly string[], summary: HTMLElement,
    blockedSites: import("../plasmid/digest").DigestResult["blockedSites"] = [],
    enzymes: readonly Enzyme[] = this.selectedDigestEnzymes(),
  ): Generator<void> {
    const cutLabel = cutCount === 1 ? "cut" : "cuts";
    const fragmentLabel = fragmentCount === 1 ? "fragment" : "fragments";
    // The Selected enzymes strip above names and counts the enzymes, so the
    // summary is the result, and Cut locations needs no second count.
    const stats = summary.createSpan({ cls: "molbio-digest-summary-stats" });
    [
      `${cutCount.toLocaleString()} ${cutLabel}`,
      `${fragmentCount.toLocaleString()} ${fragmentLabel}`,
      digestMethylationStatus({ methylationContext: this.methylationContext, hostMethylation: this.hostMethylation }),
    ].forEach((text, index) => {
      if (index > 0) stats.appendChild(document.createTextNode(" · "));
      stats.createSpan({ cls: "molbio-digest-summary-stat", text });
    });
    yield;
    const notes = groupRestrictionMethylationNotes(warnings.map(digestWarningText), blockedSites);
    const hasMethylationWarning = notes.some(n => /methylat|dam[+−]|dcm[+−]/i.test(n.message));
    if (enzymes.some(enzyme => enzyme.methylationRequirement || enzyme.methylationSensitivity) || hasMethylationWarning) {
      if (hasMethylationWarning && !this.advancedDisclosureHandled && this.advancedPickerEl) {
        this.advancedDisclosureHandled = true;
        this.advancedPickerEl.open = true;
      }
      const presets = summary.createDiv({ cls: "molbio-digest-methylation-presets", attr: { role: "group", "aria-label": "Host methylation" } });
      const select = this.contentEl?.querySelector<HTMLSelectElement>('select[name="digest-methylation-context"]');
      for (const [value, label] of Object.entries(HOST_METHYLATION_PRESETS)) {
        const button = presets.createEl("button", { text: label, attr: { type: "button", "aria-pressed": String(select?.value === value) } });
        button.addEventListener("click", () => {
          if (!select || select.disabled) return;
          select.value = value;
          select.dispatchEvent(new Event("change"));
        });
      }
    }
    const folded = notes.filter((note) => note.sites).length > DIGEST_METHYLATION_NOTE_LIMIT;
    let noteHost: HTMLElement = summary;
    for (const note of notes) {
      if (note.sites) {
        if (folded && noteHost === summary) noteHost = createMethylationNoteGroup(summary, notes);
        const details = noteHost.createEl("details", {
          cls: "molbio-export-warning molbio-export-warning--warning molbio-digest-methylation-note",
        });
        details.createEl("summary", { text: note.message });
        const sites = details.createEl("ul");
        let index = 0;
        for (const site of note.sites) {
          sites.createEl("li", {
            text: site.message.replace(` at ${site.position}:`, ` at ${site.position.toLocaleString()}:`),
            attr: { "data-site-position": String(site.position) },
          });
          if (++index % 16 === 0) yield;
        }
        yield;
        continue;
      }
      summary.createDiv({
        cls: "molbio-export-warning molbio-export-warning--warning",
        text: note.message,
        attr: { role: "status" },
      });
      yield;
    }
  }

  private collectSelectedCutLocations(enzymes: readonly Enzyme[]): DigestCutLocation[] {
    const steps = this.buildSelectedCutLocations(enzymes);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  private *buildSelectedCutLocations(enzymes: readonly Enzyme[]): Generator<void, DigestCutLocation[]> {
    if (!this.plasmid.sequence) return [];
    const locations: DigestCutLocation[] = [];
    for (const enzyme of enzymes) {
      const sites = this.siteCache.get(enzyme.name)
        ?? findRestrictionSites(this.plasmid.sequence, [enzyme], this.plasmid.topology, {
          methylationContext: this.methylationContext,
          hostMethylation: this.hostMethylation,
        });
      for (let start = 0; start < sites.length; start += 128) {
        const annotated = annotateRestrictionMethylation(sites.slice(start, start + 128).map((site) => ({ ...site })), this.plasmid.sequence, this.plasmid.topology, {
          methylationContext: this.methylationContext, hostMethylation: this.hostMethylation,
        });
        for (const site of annotated) {
          if (site.methylationWarnings?.some((warning) => warning.status === "blocked")) continue;
          const geometry = restrictionCutGeometry(site, this.plasmid.length, this.plasmid.topology);
          if (geometry) {
            const id = restrictionCutId(site, geometry);
            locations.push({ site, geometry, id, preselected: id === this.preselectedRestrictId });
          }
        }
        yield;
      }
      yield;
    }
    return locations.sort((a, b) =>
      a.geometry.topCutPosition - b.geometry.topCutPosition ||
      a.site.enzyme.name.localeCompare(b.site.enzyme.name) ||
      a.geometry.bottomCutPosition - b.geometry.bottomCutPosition
    );
  }

  private renderCutLocations(enzymes: readonly Enzyme[]): void {
    for (const _ of this.buildCutLocations(enzymes, this.cutLocationsEl)) { /* synchronous small preview */ }
  }

  /**
   * A disclosure row in the picker's own style ("Advanced"): the label, a quiet hint, a chevron. Returns its panel
   * and its hint (a row can say more than its first words, as the review's does once roles are set). `onToggle` hears every open and close, and the dialog grows or rests with it.
   */
  private buildDigestDisclosure(parent: HTMLElement, options: {
    cls: string;
    label: string;
    hint: string;
    open: boolean;
    onToggle: (open: boolean) => void;
  }): { panel: HTMLElement; hintEl: HTMLElement } {
    const details = parent.createEl("details", {
      cls: `molbio-digest-advanced molbio-digest-disclosure ${options.cls}`,
    });
    const summary = details.createEl("summary", { cls: "molbio-digest-advanced-summary" });
    summary.createSpan({ cls: "molbio-digest-disclosure-label", text: options.label });
    const hintEl = summary.createSpan({ cls: "molbio-digest-advanced-meta", text: options.hint });
    const panel = details.createDiv({ cls: "molbio-digest-advanced-panel" });
    details.open = options.open;
    // Only a person's own open or close counts: a row redrawn already open reports its opening again, and that must
    // neither reset the stored state nor resize the dialog (a role change redraws the review).
    let known = options.open;
    details.addEventListener("toggle", () => {
      if (details.open === known) return;
      known = details.open;
      options.onToggle(details.open);
      this.syncDigestDialogHeight(!details.open);
    });
    return { panel, hintEl };
  }

  /** The dialog opens at its rest height: no taller than the picker, the gel and the fragment list need. */
  private restDigestDialogHeight(): void {
    const host = this.modalEl as HTMLElement | undefined;
    const height = Number.parseFloat(host?.style?.height ?? "");
    if (!host?.style || !Number.isFinite(height)) return;
    // Only the two-column dialog is shorter: a stacked one (a 520 px pane) keeps the height it opened with.
    const width = Number.parseFloat(host.style.width);
    const stacked = Number.isFinite(width) && width < DIGEST_TWO_COLUMN_WIDTH;
    this.digestRestHeight = stacked ? height : Math.min(height, DIGEST_REST_HEIGHT);
    this.digestAppliedHeight = this.digestRestHeight;
    host.style.height = `${this.digestRestHeight}px`;
  }

  /**
   * A disclosure that a person opens grows the dialog toward its ceiling, and closing it returns the dialog to rest.
   * Only a person's own open or close calls it (and, once, the first result of a map-chosen cut, whose row opens by
   * itself), so a role or an enzyme change never resizes the dialog; a size a person dragged is kept.
   */
  private syncDigestDialogHeight(closing = false): void {
    const host = this.modalEl as HTMLElement | undefined;
    const scroller = this.contentEl;
    if (!host?.style || !scroller || !this.digestRestHeight) return;
    // The grip's pointerdown marks a person's own size ("0"), also for a drag that only changes the width.
    if (host.dataset?.molbioFrameSync === "0") return;
    if (host.style.height !== `${this.digestAppliedHeight}px`) return;
    const before = this.digestAppliedHeight;
    let height = this.digestRestHeight;
    host.style.height = `${height}px`;
    // With every row closed the dialog is at rest, whatever else overflows (that scrolls).
    if (!scroller.querySelector?.("details.molbio-digest-disclosure[open]")) {
      this.digestAppliedHeight = height;
      return;
    }
    // The frame keeps its top where it opened: growth stops where the footer and the grip would leave the window.
    const top = typeof host.getBoundingClientRect === "function" ? host.getBoundingClientRect().top : 0;
    const room = typeof window !== "undefined" ? window.innerHeight - top - 16 : DIGEST_MAX_HEIGHT;
    let ceiling = Math.max(this.digestRestHeight, Math.min(DIGEST_MAX_HEIGHT, room));
    // Closing a row never makes the dialog taller: what is left of the results scrolls inside it.
    if (closing) ceiling = Math.min(ceiling, Math.max(this.digestRestHeight, before));
    // A scrollbar that the first estimate leaves can narrow the content and add a line, so measure again.
    for (let pass = 0; pass < 3 && height < ceiling; pass++) {
      const need = scroller.scrollHeight - scroller.clientHeight;
      if (need <= 0) break;
      height = Math.min(height + need, ceiling);
      host.style.height = `${height}px`;
    }
    this.digestAppliedHeight = height;
  }

  /** The closed Cut locations row says where the cuts are: the first two by position, each enzyme with its top-strand cut. */
  private cutLocationsHint(locations: readonly DigestCutLocation[]): string {
    if (locations.length === 0) return "where each enzyme cuts";
    const shown = locations.slice(0, 2).map(({ site, geometry }) => `${site.enzyme.name} (${geometry.topCutPosition.toLocaleString()})`);
    return locations.length > 2 ? `${shown.join(", ")}, +${locations.length - 2} more` : shown.join(", ");
  }

  /** Launched for one cut, or for one named enzyme: its Cut locations row starts open. */
  private launchedForCut(): boolean {
    return !!(this.preselectedRestrictId || this.preselectedEnzyme);
  }

  /** The first result for a cut or an enzyme the dialog was launched for: its row opened by itself, so the dialog grows for it, once. */
  private growForPreselectedCutOnce(): void {
    if (this.digestPreselectedCutGrown || !this.launchedForCut()) return;
    this.digestPreselectedCutGrown = true;
    this.syncDigestDialogHeight();
  }

  private *buildCutLocations(enzymes: readonly Enzyme[], wrap: HTMLElement): Generator<void> {
    const locations = yield* this.buildSelectedCutLocations(enzymes);
    wrap.toggleClass("is-empty", false);

    // One row like "Advanced": closed until a person opens it, and open for a cut or an enzyme the dialog was launched for.
    const { panel: disclosure } = this.buildDigestDisclosure(wrap, {
      cls: "molbio-digest-cut-disclosure",
      label: "Cut locations",
      hint: this.cutLocationsHint(locations),
      open: this.cutLocationsOpen ?? (this.launchedForCut() || locations.some((location) => location.preselected)),
      onToggle: (open) => {
        this.cutLocationsOpen = open;
        if (open) this.scrollPreselectedCutRowIntoView();
      },
    });

    if (locations.length === 0) {
      disclosure.createDiv({
        cls: "molbio-digest-cut-locations-empty",
        text: this.plasmid.sequence
          ? "No matching cut sites for the selected enzymes."
          : "Add a sequence to show enzyme cut coordinates.",
      });
      return;
    }

    const tableWrap = disclosure.createDiv({ cls: "molbio-digest-cut-location-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-digest-cut-location-table" });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    for (const col of ["Enzyme", "Site", "Nicks", "End"]) {
      headerRow.createEl("th", { text: col, attr: { scope: "col" } });
    }

    const renderRow = (tbody: HTMLElement, index: number): void => {
      const { site, geometry, id, preselected } = locations[index];
      const row = tbody.createEl("tr");
      row.addClass(site.enzyme.typeIIs ? "molbio-digest-cut-row--type-iis" : "molbio-digest-cut-row--type-ii");
      if (preselected) {
        row.addClass("is-preselected");
        row.dataset.preselected = "true";
        row.setAttribute("aria-current", "true");
      }
      row.dataset.restrictId = id;
      row.dataset.enzyme = site.enzyme.name;
      row.dataset.topCut = String(geometry.topCutPosition);
      row.dataset.bottomCut = String(geometry.bottomCutPosition);
      row.dataset.overhangKind = geometry.overhangKind;
      row.dataset.cutClass = this.formatCutClass(site, geometry);
      row.dataset.cutClassCompact = this.formatCutClassCompact(site, geometry);
      row.setAttribute("data-restrict-id", id);
      row.setAttribute("data-type-iis", site.enzyme.typeIIs ? "true" : "false");
      row.tabIndex = 0;
      const enzymeCell = row.createEl("td", { cls: "molbio-digest-cut-enzyme-cell" });
      enzymeCell.createSpan({ cls: "molbio-digest-cut-enzyme-name", text: site.enzyme.name });
      enzymeCell.createSpan({ cls: "molbio-digest-cut-recognition", text: site.enzyme.recognition });
      const siteCell = row.createEl("td", { cls: "molbio-digest-cut-site-cell" });
      siteCell.createSpan({ text: this.formatRecognitionSpan(geometry) });
      siteCell.createSpan({ cls: "molbio-digest-cut-strand", text: `(${site.strand === -1 ? "-" : "+"})` });
      const nickCell = row.createEl("td", { cls: "molbio-digest-cut-nicks" });
      nickCell.createSpan({
        cls: "molbio-digest-cut-nick-pair",
        text: `top ${geometry.topCutPosition.toLocaleString()} / bottom ${geometry.bottomCutPosition.toLocaleString()}`,
      });
      nickCell.createSpan({
        cls: "molbio-digest-cut-model",
        text: this.formatCutClassCompact(site, geometry),
      });
      this.renderDigestCutSchematic(nickCell, site, geometry);
      const endCell = row.createEl("td", { cls: "molbio-digest-cut-end-cell" });
      endCell.createSpan({
        cls: `molbio-digest-end-type molbio-digest-end-type--${geometry.overhangKind}`,
        text: this.formatCutGeometryType(geometry, site),
      });
      endCell.createSpan({ cls: "molbio-digest-cut-span", text: this.formatOverhangSpan(geometry) });
      const rowCutSummary = [
        preselected ? "selected restriction cut" : "",
        `${site.enzyme.name} ${site.enzyme.recognition}`,
        `recognition site ${this.formatRecognitionSpan(geometry)}`,
        `strand ${site.strand === -1 ? "minus" : "plus"}`,
        `top cut after ${geometry.topCutPosition}`,
        `bottom cut after ${geometry.bottomCutPosition}`,
        this.formatCutGeometryType(geometry, site),
        this.formatOverhangSpan(geometry),
        this.formatCutClass(site, geometry),
      ].filter(Boolean).join(", ");
      row.dataset.cutSummary = rowCutSummary;
    };
    const initialIndex = locations.findIndex((location) => location.preselected);
    yield* this.buildDigestRowWindow(table, locations.length, 4, 56, "Cut locations", renderRow, initialIndex);
  }

  /** Called only after all result sections have been published. */
  private scrollPreselectedCutRowIntoView(): void {
    const row = this.cutLocationsEl.querySelector<HTMLElement>('[data-preselected="true"]');
    const tableWrap = row?.closest<HTMLElement>(".molbio-digest-row-window, .molbio-digest-cut-location-table-wrap");
    if (!row || !tableWrap) return;
    // A scroll written while the row is closed is lost (nothing is laid out), leaving a virtualized table blank on opening:
    // opening the row calls this again.
    if (!row.closest<HTMLDetailsElement>("details")?.open) return;
    window.setTimeout(() => {
      if (!row.isConnected || !this.cutLocationsEl.contains(row)) return;
      if (tableWrap.classList.contains("molbio-digest-row-window")) {
        // Match the initial window using estimates; detached scroll writes can
        // be clamped to zero, so initialize the viewport after publication.
        tableWrap.scrollTop = Number(row.dataset.rowIndex) * parseFloat(row.style.height);
      }
      const rowBounds = row.getBoundingClientRect();
      const viewportBounds = tableWrap.getBoundingClientRect();
      const rowTop = rowBounds.top - viewportBounds.top + tableWrap.scrollTop;
      const rowBottom = rowTop + rowBounds.height;
      const visibleTop = tableWrap.scrollTop;
      const visibleBottom = visibleTop + tableWrap.clientHeight;
      if (rowTop < visibleTop || rowBottom > visibleBottom) {
        tableWrap.scrollTop = Math.max(0, rowTop);
      }
    }, 0);
  }

  private renderDigestCutSchematic(parent: HTMLElement, site: RestrictionSite, geometry: RestrictionCutGeometry): void {
    renderRestrictionCutSchematic(parent, {
      enzymeName: site.enzyme.name,
      recognition: site.enzyme.recognition,
      strand: site.strand,
      typeIIs: Boolean(site.enzyme.typeIIs),
    }, geometry, {
      classPrefix: "molbio-digest-cut-schematic",
      datasetFlag: "digestCutSchematic",
      compact: true,
      decorative: true,
      plasmidLength: this.plasmid.length,
    });
  }

  private formatRecognitionSpan(geometry: RestrictionCutGeometry): string {
    const start = geometry.recognitionStart.toLocaleString();
    const end = geometry.recognitionEnd.toLocaleString();
    return geometry.recognitionStart <= geometry.recognitionEnd
      ? `${start}..${end}`
      : `${start}..${end} (wrap)`;
  }

  private formatCutGeometryType(geometry: RestrictionCutGeometry, site?: RestrictionSite): string {
    const prefix = site?.enzyme.typeIIs ? "Type IIS " : "";
    if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) return `${prefix}blunt`;
    const side = geometry.overhangKind === "5prime" ? "5' sticky" : "3' sticky";
    return `${prefix}${geometry.overhangLength} bp ${side}`;
  }

  private formatOverhangSpan(geometry: RestrictionCutGeometry): string {
    if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) return "aligned nicks";
    return `${geometry.overhangStartPosition.toLocaleString()}..${geometry.overhangEndPosition.toLocaleString()}`;
  }

  private formatCutClass(site: RestrictionSite, geometry: RestrictionCutGeometry): string {
    const meta = site.enzyme.typeIIs;
    if (!meta) return "Type II, inside site";
    const topDelta = this.relativeTypeIIsCutOffset(site, geometry, geometry.topCutPosition);
    const bottomDelta = this.relativeTypeIIsCutOffset(site, geometry, geometry.bottomCutPosition);
    return `Type IIS; top ${this.formatSignedOffset(topDelta)} / bottom ${this.formatSignedOffset(bottomDelta)} from site`;
  }

  private formatCutClassCompact(site: RestrictionSite, geometry: RestrictionCutGeometry): string {
    if (!site.enzyme.typeIIs) return "inside site";
    const topDelta = this.relativeTypeIIsCutOffset(site, geometry, geometry.topCutPosition);
    const bottomDelta = this.relativeTypeIIsCutOffset(site, geometry, geometry.bottomCutPosition);
    return `Type IIS ${this.formatSignedOffset(topDelta)}/${this.formatSignedOffset(bottomDelta)} from site`;
  }

  private relativeTypeIIsCutOffset(site: RestrictionSite, geometry: RestrictionCutGeometry, cutPosition: number): number {
    const anchor = site.strand === -1
      ? geometry.recognitionStart - 1
      : geometry.recognitionEnd;
    let delta = cutPosition - anchor;
    if (this.plasmid.topology === "circular" && this.plasmid.length > 0) {
      const half = this.plasmid.length / 2;
      if (delta > half) delta -= this.plasmid.length;
      if (delta < -half) delta += this.plasmid.length;
    }
    return delta;
  }

  private formatSignedOffset(value: number): string {
    if (value === 0) return "0";
    return value > 0 ? `+${value}` : String(value);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Gel visualization
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Float band details beside the gel inside the modal container, so the card
   * never pushes the layout and is not clipped by the gel's overflow.
   */
  private showGelHoverCard(bar: SVGGraphicsElement, card: DigestGelHoverCard): void {
    const host = this.containerEl;
    let el = this.gelHoverCardEl;
    if (!el || el.parentElement !== host) {
      el = host.createDiv({ cls: "molbio-digest-gel-hover-card", attr: { "aria-hidden": "true" } });
      this.gelHoverCardEl = el;
    }
    el.empty();
    el.createDiv({ cls: "molbio-digest-gel-hover-card-title", text: card.title });
    for (const line of card.lines) el.createDiv({ cls: "molbio-digest-gel-hover-card-line", text: line });

    const gap = 8;
    const hostRect = host.getBoundingClientRect();
    const viewport = this.contentEl;
    const viewportRect = viewport.getBoundingClientRect();
    const style = viewport.ownerDocument.defaultView!.getComputedStyle(viewport);
    const leftEdge = viewportRect.left + viewport.clientLeft;
    const topEdge = viewportRect.top + viewport.clientTop;
    const bounds = {
      left: leftEdge + (parseFloat(style.paddingLeft) || 0),
      right: leftEdge + viewport.clientWidth - (parseFloat(style.paddingRight) || 0),
      top: topEdge + (parseFloat(style.paddingTop) || 0),
      bottom: topEdge + viewport.clientHeight - (parseFloat(style.paddingBottom) || 0),
    };
    el.style.maxWidth = `${Math.max(0, Math.min(280, bounds.right - bounds.left - gap * 2))}px`;
    el.style.maxHeight = `${Math.max(0, bounds.bottom - bounds.top - gap * 2)}px`;
    const barRect = bar.getBoundingClientRect();
    const gelRect = (this.gelEl ?? bar.ownerSVGElement ?? bar).getBoundingClientRect();
    const cardRect = el.getBoundingClientRect();
    const centeredTop = barRect.top + barRect.height / 2 - cardRect.height / 2;
    // Prefer the gel column; the left column contains the active picker.
    const candidates = [
      [gelRect.right + gap, centeredTop],
      [gelRect.left, gelRect.bottom + gap],
      [gelRect.left - cardRect.width - gap, centeredTop],
      [barRect.right + gap, centeredTop],
      [barRect.left - cardRect.width - gap, centeredTop],
      [gelRect.left, gelRect.top - gap - cardRect.height],
      [barRect.left, barRect.top - gap - cardRect.height],
      [barRect.left, barRect.bottom + gap],
    ];
    // Exclude individual enzyme chips inside picker grids and measure the grid containers instead.
    const controls = Array.from(viewport.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, summary, a[href], [role=option]:not(.molbio-digest-enzyme-chip), [role=button], .molbio-digest-enzyme-grid",
    )).filter(control => !control.closest(".molbio-digest-gel-svg") && control.checkVisibility?.() !== false)
      .map(control => control.getBoundingClientRect()).filter(rect => rect.width > 0 && rect.height > 0);
    const overlaps = (left: number, top: number, rect: DOMRect) =>
      left < rect.right && left + cardRect.width > rect.left && top < rect.bottom && top + cardRect.height > rect.top;
    const position = candidates.filter(([x, y], index) => index > 2 || (
      x >= bounds.left + gap && x + cardRect.width <= bounds.right - gap
      && (index !== 1 || (y >= bounds.top + gap && y + cardRect.height <= bounds.bottom - gap))
    )).map(([x, y]) => [
      Math.max(bounds.left + gap, Math.min(x, bounds.right - cardRect.width - gap)),
      Math.max(bounds.top + gap, Math.min(y, bounds.bottom - cardRect.height - gap)),
    ]).find(([x, y]) => !overlaps(x, y, barRect) && !controls.some(rect => overlaps(x, y, rect)));
    if (!position) { this.hideGelHoverCard(); return; }
    el.style.left = `${position[0] - hostRect.left}px`;
    el.style.top = `${position[1] - hostRect.top}px`;
    el.addClass("is-visible");
  }

  private hideGelHoverCard(): void {
    this.gelHoverCardEl?.removeClass("is-visible");
  }

  private renderGel(fragments: DigestFragment[], enzymes?: readonly Enzyme[]): void {
    for (const _ of this.buildGel(fragments, this.gelEl, enzymes)) { /* synchronous small preview */ }
    this.fitGelLadderLabels();
  }

  private *buildGel(fragments: DigestFragment[], container: HTMLElement, enzymes: readonly Enzyme[] = this.selectedDigestEnzymes()): Generator<void> {
    // Bars are rebuilt below; their pointerleave never fires once removed.
    this.hideGelHoverCard();
    const image = buildDigestGelExportSvg({
      sourceName: this.plasmid.name,
      enzymeNames: enzymes.map(enzyme => enzyme.name),
      topology: this.plasmid.topology,
      sourceLength: this.plasmid.length,
      fragmentLengths: fragments.map(fragment => fragment.length),
    });
    const gelLayout = image.layout;
    const subAgaroseResolutionCount = fragments.filter(fragment => fragment.length < 50).length;
    const doc = container.ownerDocument;
    // Only parse our escaped, pure renderer's SVG, never note markup.
    const parsed = new doc.defaultView!.DOMParser().parseFromString(image.svg, "image/svg+xml");
    const svg = doc.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
    const svgNS = "http://www.w3.org/2000/svg";
    svg.setAttribute("class", "molbio-digest-gel-svg");
    svg.setAttribute("role", "group");
    // The dialog already names and summarizes the digest. Retain only the
    // panel and lane titles; exported artwork keeps its full page unchanged.
    // Beside the picker the drawing spans the results column and takes its height; stacked, it keeps the export's crop.
    const columnFit = this.digestGelColumnFit();
    // Measured in the drawing's own font, so a leader stops the same 6 px short of every label.
    const context = columnFit ? doc.createElement("canvas").getContext("2d") : null;
    const measure = context ? (text: string, fontSize: number): number => {
      context.font = `${fontSize}px Helvetica, Arial, sans-serif`;
      return context.measureText(text).width;
    } : undefined;
    const fit = columnFit ? fitDigestGelPreview(svg, image, columnFit.width, columnFit.height, measure) : null;
    const mapY = (y: number): number => {
      const position = digestMigrationY(y, gelLayout, this.agarosePercent);
      return fit ? fit.mapY(position) : position;
    };
    if (!fit) {
      const panelTop = image.gelPanel.y - 30;
      const panelHeight = image.gelPanel.height + 38;
      svg.setAttribute("viewBox", `0 ${panelTop} ${image.width} ${panelHeight}`);
      svg.setAttribute("height", String(panelHeight));
    }
    svg.querySelectorAll("title").forEach(node => node.remove());
    if (fragments.length > Math.floor((gelLayout.config.height - gelLayout.config.paddingTop - gelLayout.config.paddingBottom) / 15)) {
      svg.dataset.skipLabelMeasurement = "true";
    }
    const textClasses: Record<string, string> = {
      "lane-label": "molbio-digest-gel-lane-label",
      "ladder-label": "molbio-digest-gel-ladder-label",
      "fragment-label": "molbio-digest-gel-bar-label",
    };
    let fragmentLabelIndex = 0;
    svg.querySelectorAll("text").forEach((node, index) => {
      const role = image.textBoxes[index].role;
      let cls = textClasses[role];
      if (!cls) { node.remove(); return; }
      if (role === "fragment-label") {
        const label = gelLayout.labels[fragmentLabelIndex++];
        if (label.count > 1) {
          cls += " molbio-digest-gel-label--clustered";
          setSvgAccessibleLabel(node, `${node.textContent}. ${label.count} close fragment bands share this label.`, svg);
        }
      }
      node.setAttribute("class", cls);
    });
    for (const rect of Array.from(svg.querySelectorAll("rect"))) {
      const fill = rect.getAttribute("fill");
      if (fill === DIGEST_GEL_EXPORT_COLORS.page) { rect.remove(); continue; }
      // Screen only: the panel's corners run concentric with the tray's 10 px (6 px at the usual 420 px width).
      if (fill === DIGEST_GEL_EXPORT_COLORS.gel) { rect.setAttribute("class", "molbio-digest-gel-bg"); rect.setAttribute("rx", "8.6"); }
      if (fill === DIGEST_GEL_EXPORT_COLORS.well) {
        // Screen only: a well is an open slot at the top of its lane (the gel's ground inside a rim, taller than any
        // band), so it does not read as a band; it keeps the export's centre. The exported gel keeps its filled well.
        const exportY = Number(rect.getAttribute("y"));
        const exportHeight = Number(rect.getAttribute("height"));
        rect.setAttribute("class", "molbio-digest-gel-well");
        rect.setAttribute("fill", DIGEST_GEL_EXPORT_COLORS.gel);
        rect.setAttribute("stroke", DIGEST_GEL_PREVIEW_WELL.rim);
        rect.setAttribute("stroke-width", "1");
        rect.setAttribute("vector-effect", "non-scaling-stroke");
        rect.setAttribute("y", String(exportY + (exportHeight - DIGEST_GEL_PREVIEW_WELL.height) / 2));
        rect.setAttribute("height", String(DIGEST_GEL_PREVIEW_WELL.height));
        rect.setAttribute("rx", "1.5");
      }
      if (fill === DIGEST_GEL_EXPORT_COLORS.ladderBand) rect.setAttribute("class", "molbio-digest-gel-ladder");
    }
    for (const leader of Array.from(svg.querySelectorAll("path"))) {
      leader.setAttribute("class", "molbio-digest-gel-label-leader");
      leader.setAttribute("aria-hidden", "true");
    }
    const ladderBand = svg.querySelector<SVGRectElement>(".molbio-digest-gel-ladder");
    const ladderLabel = svg.querySelector<SVGTextElement>(".molbio-digest-gel-ladder-label");
    const controls = container.createDiv({ cls: "molbio-digest-gel-controls" });
    const ladder = controls.createEl("label", { text: "Ladder " }).createEl("select");
    for (const name of Object.keys(GEL_LADDERS)) ladder.createEl("option", { text: name, attr: { value: name } });
    ladder.value = this.previewLadder ?? "1 kb Plus";
    const agarose = controls.createEl("label", { text: "Agarose " }).createEl("select");
    for (const percent of Object.keys(AGAROSE_RANGES)) agarose.createEl("option", { text: percent + "%", attr: { value: percent } });
    agarose.value = this.agarosePercent ?? "1.0";
    const rangeHint = controls.createSpan({ cls: "molbio-modal-hint", attr: { "aria-live": "polite" } });
    const updateRange = (): void => {
      this.agarosePercent = agarose.value as keyof typeof AGAROSE_RANGES;
      const [low, high] = AGAROSE_RANGES[this.agarosePercent];
      const count = fragments.filter(frag => frag.length >= low && frag.length <= high).length;
      rangeHint.setText(`${count}/${fragments.length} fragments in typical separation range (${formatBp(low)}–${formatBp(high)} bp).`);
    };
    const updateLadder = (): void => {
      if (!ladderBand || !ladderLabel) return;
      this.previewLadder = ladder.value as keyof typeof GEL_LADDERS;
      replaceDigestLadder(svg, ladderBand, ladderLabel, gelLayout, this.previewLadder, mapY);
      this.fitGelLadderLabels();
    };
    ladder.addEventListener("change", updateLadder);
    updateRange();
    updateLadder();
    const drawnBands = Array.from(svg.querySelectorAll<SVGRectElement>("rect[fill-opacity]"));
    positionDigestBands(svg, gelLayout, drawnBands, mapY);
    const updateHits: (() => void)[] = [];
    agarose.addEventListener("change", () => {
      updateRange();
      updateLadder();
      positionDigestBands(svg, gelLayout, drawnBands, mapY);
      updateHits.forEach(update => update());
    });
    yield;

    const bandMass = (band: { lengths: readonly { length: number; count: number }[] }): number =>
      band.lengths.reduce((sum, entry) => sum + entry.length * entry.count, 0);
    const maximumBandMass = Math.max(1, ...gelLayout.displayBands.map(bandMass));
    for (const [index, band] of gelLayout.displayBands.entries()) {
      const bar = doc.createElementNS(svgNS, "g");
      // Grow isolated targets to 24 px at 376/600 scale (a 520 px window), but
      // never cover a neighbouring band. Dense bands also have full-size table
      // row targets.
      const drawnBand = drawnBands[index];
      const previous = gelLayout.displayBands[index - 1];
      const next = gelLayout.displayBands[index + 1];
      const hit = doc.createElementNS(svgNS, "rect");
      hit.setAttribute("x", drawnBand.getAttribute("x")!);
      hit.setAttribute("width", drawnBand.getAttribute("width")!);
      const updateHit = () => {
        const bandY = mapY(band.y);
        const hitTop = Math.max(bandY - 19.5, previous ? (mapY(previous.y) + bandY) / 2 : -Infinity);
        const hitBottom = Math.min(bandY + 19.5, next ? (mapY(next.y) + bandY) / 2 : Infinity);
        hit.setAttribute("y", String(hitTop));
        hit.setAttribute("height", String(hitBottom - hitTop));
      };
      updateHit();
      updateHits.push(updateHit);
      hit.setAttribute("fill", "transparent");
      hit.setAttribute("aria-hidden", "true");
      bar.appendChild(hit);
      drawnBand.setAttribute("class", "molbio-digest-gel-band");
      drawnBand.setAttribute("aria-hidden", "true");
      drawnBand.setAttribute("fill-opacity", String(digestGelPreviewBandOpacity(bandMass(band), maximumBandMass)));
      drawnBand.replaceWith(bar);
      bar.appendChild(drawnBand);
      bar.setAttribute(
        "class",
        `molbio-digest-gel-bar${band.count > 1 ? " molbio-digest-gel-bar--clustered" : ""}`,
      );
      if (band.sourceIndexes.length === 1) {
        bar.setAttribute("data-frag", String(band.sourceIndexes[0]));
      }
      bar.setAttribute("data-frags", band.sourceIndexes.join(","));
      bar.setAttribute("tabindex", "0");
      bar.setAttribute("focusable", "true");
      bar.setAttribute("role", "button");
      // SVG nodes must not carry aria-label (Obsidian's tooltip handler
      // calls HTMLElement#isShown on it and throws). Name the band through a
      // referenced <desc> and show the details in our own hover card.
      setSvgAccessibleLabel(bar, formatDigestGelDisplayBandAccessibilityLabel(band, fragments), svg);
      const hoverCard = digestGelBandHoverCard(band, fragments);
      const showBandDetails = (): void => this.showGelHoverCard(bar, hoverCard);
      const hideBandDetails = (): void => this.hideGelHoverCard();
      bar.addEventListener("pointerenter", showBandDetails);
      bar.addEventListener("pointerleave", hideBandDetails);
      bar.addEventListener("focus", showBandDetails);
      bar.addEventListener("blur", hideBandDetails);

      yield;
    }

    const clusteredLabels = gelLayout.labels.filter((label) => label.count > 1);
    const hasClusteredLabels = clusteredLabels.length > 0;
    const gelDescriptionParts: string[] = [];
    gelDescriptionParts.push("Restriction digest gel preview with log-scale ladder and digest lanes.");
    gelDescriptionParts.push(`${fragments.length.toLocaleString()} fragments are represented by ${gelLayout.displayBands.length.toLocaleString()} display bands.`);
    if (hasClusteredLabels) {
      gelDescriptionParts.push("Close fragments may co-migrate into a single display band.");
    }
    if (gelLayout.omittedLabelCount > 0) {
      gelDescriptionParts.push(
        `${gelLayout.omittedLabelCount.toLocaleString()} gel fragment labels omitted to prevent overlap; see the fragment table for all lengths.`,
      );
    }
    if (subAgaroseResolutionCount > 0) {
      gelDescriptionParts.push(
        `${subAgaroseResolutionCount.toLocaleString()} fragment${subAgaroseResolutionCount === 1 ? " is" : "s are"} below 50 bp; those positions are schematic and may not resolve on a standard agarose gel.`,
      );
    }
    setSvgAccessibleLabel(svg, gelDescriptionParts.join(" "), svg);

    // The frame is the gel's box: the tray behind the panel is drawn in CSS pixels, not scaled with the drawing.
    const gelFrame = container.createDiv({ cls: "molbio-digest-gel-frame" });
    gelFrame.appendChild(svg);
    if (fit) {
      gelFrame.addClass("is-column-fit");
      gelFrame.style.setProperty("--molbio-digest-gel-tray-left", `${(fit.tray.left * 100).toFixed(4)}%`);
      gelFrame.style.setProperty("--molbio-digest-gel-tray-top", `${(fit.tray.top * 100).toFixed(4)}%`);
      gelFrame.style.setProperty("--molbio-digest-gel-tray-width", `${(fit.tray.width * 100).toFixed(4)}%`);
      gelFrame.style.setProperty("--molbio-digest-gel-tray-height", `${(fit.tray.height * 100).toFixed(4)}%`);
    }
    container.createDiv({ cls: "molbio-digest-gel-caption", text: DIGEST_GEL_CAPTION.join(" ") });
    yield;

    if (hasClusteredLabels || gelLayout.omittedLabelCount > 0 || subAgaroseResolutionCount > 0) {
      const noteParts: string[] = [];
      if (subAgaroseResolutionCount > 0) {
        noteParts.push(digestSmallFragmentWarning(fragments));
      } else if (hasClusteredLabels) {
        const labelTexts = clusteredLabels.map((label) => label.text);
        if (labelTexts.length <= 3) {
          const labelText = labelTexts.join(", ");
          const clusteredFragmentCount = clusteredLabels.reduce((sum, label) => sum + label.count, 0);
          noteParts.push(`${clusteredFragmentCount.toLocaleString()} close fragments co-migrate in the preview (${labelText}); exact sizes are listed below.`);
        } else {
          noteParts.push(`${labelTexts.length.toLocaleString()} gel labels combined; the table has exact sizes.`);
        }
      }
      if (gelLayout.omittedLabelCount > 0) {
        noteParts.push(`${gelLayout.omittedLabelCount.toLocaleString()} labels hidden to prevent overlap; all fragments are listed below.`);
      }
      appendKeepingSizesWhole(container.createDiv({ cls: "molbio-digest-gel-note" }), noteParts.join(" "));
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Fragment table
  // ──────────────────────────────────────────────────────────────────────────

  private *buildReleaseReview(
    parent: HTMLElement,
    fragments: DigestFragment[],
    selectedEnzymes: Enzyme[],
  ): Generator<void, Map<string, DigestReleaseCandidateAssessment>> {
    const assessmentsByKey = new Map<string, DigestReleaseCandidateAssessment>();
    const context = this.releaseReviewContext;
    if (!context) return assessmentsByKey;

    const section = parent.createDiv({
      cls: "molbio-digest-release-context",
      attr: {
        role: "region",
        "aria-label": "Golden Gate release fragment review",
      },
    });
    const heading = section.createDiv({ cls: "molbio-digest-review-heading" });
    heading.createEl("strong", { text: "Direct release review" });
    heading.createSpan({
      text: `${context.partLabel} · ${context.sourceLabel} · ${context.enzymeName}`,
    });

    const modal = this;
    const renderRangeReturn = function* (preferredFragmentKey?: string): Generator<void> {
      if (!context.onApplyRange) return;
      const choices = fragments.filter((fragment) => Boolean(fragment.sequence));
      if (choices.length === 0) return;
      const controls = section.createDiv({ cls: "molbio-digest-quick-buttons" });
      const select = controls.createEl("select", {
        attr: { "aria-label": "Physical release fragment to use in Golden Gate" },
      });
      // This host is detached until publication. Defer single-select default
      // selection until all options exist, avoiding a growing scan per insert.
      select.multiple = true;
      const optionHost = modal.digestChoiceHost(select);
      for (let index = 0; index < choices.length; index++) {
        const fragment = choices[index];
        const key = digestFragmentKey(fragment);
        const option = optionHost.createEl("option", {
          value: key,
          text: `Fragment ${index + 1} · ${formatBp(fragment.start)}..${formatBp(fragment.end)} · ${formatBp(fragment.length)} bp`,
        });
        if (key === preferredFragmentKey) option.selected = true;
        if (index % 16 === 15) yield;
      }
      if (optionHost === select) select.multiple = false;
      const applyBtn = controls.createEl("button", {
        text: preferredFragmentKey ? "Use likely range" : "Use selected range",
        attr: { type: "button" },
      });
      applyBtn.addEventListener("click", () => {
        const fragment = choices.find((candidate) => digestFragmentKey(candidate) === select.value);
        if (!fragment) return;
        context.onApplyRange?.({
          start: fragment.start,
          end: fragment.end,
          length: fragment.length,
          wrapsOrigin: modal.plasmid.topology === "circular" && fragment.start > fragment.end,
        });
        modal.closeNow();
      });
    };

    if (!context.targetRange) {
      section.createEl("p", {
        text: context.onApplyRange
          ? "No source range was supplied, so fragments are not ranked. Choose a physical fragment below and apply its coordinates to Golden Gate."
          : "No explicit source range was supplied, so fragments are not ranked. Set a source range in Golden Gate to compare coordinates. This check is optional for already-flanked donors; primer-generated parts use assembly primers.",
      });
      yield* renderRangeReturn();
      return assessmentsByKey;
    }

    const exactExpectedDigest =
      selectedEnzymes.length === 1
      && selectedEnzymes[0].name.toLowerCase() === context.enzymeName.toLowerCase();
    if (!exactExpectedDigest) {
      section.createEl("p", {
        text: `Select only ${context.enzymeName} to compare physical release fragments with the declared ${context.targetRange.start.toLocaleString()}..${context.targetRange.end.toLocaleString()} source range.`,
      });
      return assessmentsByKey;
    }

    try {
      const assessment = assessDigestReleaseCandidates(fragments, {
        parentLength: this.plasmid.length,
        topology: this.plasmid.topology,
        targetRange: context.targetRange,
        expectedEnzyme: context.enzymeName,
      });
      for (const candidate of assessment.candidates) {
        assessmentsByKey.set(candidate.fragmentKey, candidate);
      }
      section.createEl("p", {
        text: `${context.targetRange.start.toLocaleString()}..${context.targetRange.end.toLocaleString()} · ${assessment.targetLength?.toLocaleString() ?? "—"} bp. ${assessment.message}`,
      });
      if (assessment.likelyFragmentKey) {
        const likely = assessmentsByKey.get(assessment.likelyFragmentKey);
        if (likely) {
          section.createDiv({
            cls: "molbio-digest-release-rationale",
            text: `Likely match rationale: ${likely.rationale} This is guidance only; no fragment is selected.`,
          });
        }
      }
      yield* renderRangeReturn(assessment.likelyFragmentKey ?? undefined);
    } catch (error) {
      section.createEl("p", {
        text: error instanceof Error
          ? `Release comparison unavailable: ${error.message}`
          : "Release comparison unavailable for this source range.",
      });
    }
    return assessmentsByKey;
  }

  private *buildLigationPairReview(
    parent: HTMLElement,
    fragments: DigestFragment[],
    selectedEnzymes: Enzyme[],
  ): Generator<void> {
    const fragmentsWithSequence = fragments.filter((fragment) => !!fragment.sequence);
    if (fragmentsWithSequence.length === 0) {
      this.setDigestLigate(null, DIGEST_LIGATE_NEEDS_TWO);
      return;
    }

    const backbone = this.findSelectedDigestFragment(fragments, this.ligationRoleSelection.backboneKey);
    const insert = this.findSelectedDigestFragment(fragments, this.ligationRoleSelection.insertKey);
    // The second step: one row under the fragment list, closed until a person opens it. Roles are set inside it, and
    // Ligate in the footer reads them at the moment of its click. Closed, the row still says the result.
    const { panel: reviewPanel, hintEl: reviewHint } = this.buildDigestDisclosure(parent, {
      cls: "molbio-digest-ligation-disclosure",
      label: "Ligation review",
      hint: "backbone, insert and end match",
      open: this.ligationReviewOpen,
      onToggle: (open) => { this.ligationReviewOpen = open; },
    });
    const section = reviewPanel.createDiv({
      cls: "molbio-digest-ligation-review",
      attr: {
        role: "region",
        "aria-label": "Ligation fragment role review",
      },
    });

    const roles = section.createDiv({ cls: "molbio-digest-ligation-roles" });
    yield* this.buildDigestLigationRole(roles, "backbone", backbone, fragments, selectedEnzymes);
    yield* this.buildDigestLigationRole(roles, "insert", insert, fragments, selectedEnzymes);

    // The result sits right under the roles; until both are set, the footer's hint gives Ligate's reason.
    const status = section.createDiv({
      cls: "molbio-digest-ligation-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    let reasonsToShow: string[] = [];
    if (backbone && insert) {
      const assessment = assessDigestLigationPair(backbone.fragment, insert.fragment, this.plasmid);
      status.addClass(`is-${assessment.status}`);
      // The closed row says the result too, so a person who set the roles and closed it still sees whether the ends match.
      reviewHint.setText(`${assessment.summary.replace(/\.$/, "")} · Edit roles`);
      reviewHint.addClass(`is-${assessment.status}`);
      // The line never wraps (the links below must not move), so a narrow dialog can cut it: hover gives it whole.
      status.createEl("strong", { text: assessment.summary, attr: { "aria-label": assessment.summary } });
      reasonsToShow = assessment.reasons.slice(0, 3);
      this.setDigestLigate(assessment.canContinue ? { backbone, insert } : null, "These fragments cannot ligate.");
    } else if (backbone || insert) {
      this.setDigestLigate({ backbone: backbone ?? undefined, insert: insert ?? undefined }, DIGEST_LIGATE_NEEDS_ROLES);
    } else {
      this.setDigestLigate(null, DIGEST_LIGATE_NEEDS_ROLES);
    }

    // One reserved row under the result: each link shows only when it can act,
    // so setting a role moves nothing. Ligate itself is in the footer.
    const actions = section.createDiv({ cls: "molbio-digest-ligation-review-actions" });
    const clearBtn = actions.createEl("button", {
      cls: "molbio-text-btn",
      text: "Clear roles",
      attr: { type: "button" },
    });
    clearBtn.disabled = !backbone && !insert;
    clearBtn.addEventListener("click", () => {
      this.ligationRoleSelection = { backboneKey: null, insertKey: null };
      this.rerenderDigestFragmentReview(fragments, selectedEnzymes);
    });

    // The chosen backbone carries into Ligation even when the insert
    // comes from another plasmid note (Ligation opens at step 2).
    const otherInsertBtn = actions.createEl("button", {
      cls: "molbio-text-btn molbio-digest-ligation-other-insert",
      text: "Use backbone with another insert",
      attr: { type: "button" },
    });
    otherInsertBtn.disabled = !backbone;
    if (backbone) {
      otherInsertBtn.addEventListener("click", () => {
        this.openDigestLigation({
          preloadedBackbone: this.preloadedDigestFragment(backbone.fragment, backbone.index),
        });
      });
    }

    // The reasons vary in length, so they sit below the links and never push them.
    if (reasonsToShow.length > 0) {
      const reasons = section.createDiv({
        cls: "molbio-digest-ligation-reasons",
        attr: { role: "status", "aria-live": "polite" },
      }).createEl("ul");
      for (const reason of reasonsToShow) reasons.createEl("li", { text: reason });
    }
  }

  /** Ligate sits in the footer from the start: disabled with its reason, or the one primary. */
  private renderDigestLigate(closeBtn?: HTMLButtonElement): void {
    const row = this.footerActionsEl?.querySelector<HTMLElement>(".molbio-modal-footer-buttons") ?? this.footerActionsEl;
    if (!row) return;
    const hint = this.ligateHintEl = row.createDiv({
      cls: "molbio-footer-reason",
      attr: { id: nextDigestControlId("digest-ligate-reason"), role: "status", "aria-live": "polite" },
    });
    if (closeBtn) closeBtn.after(hint);
    else row.prepend(hint);
    const handoffBtn = this.ligateBtn = row.createEl("button", {
      cls: "mod-cta molbio-digest-ligation-confirm",
      text: "Ligate",
      attr: { type: "button", "aria-describedby": hint.id },
    });
    handoffBtn.addEventListener("click", () => {
      if (!this.ligatePair || handoffBtn.disabled) return;
      const { backbone, insert } = this.ligatePair;
      this.openDigestLigation({
        preloadedBackbone: backbone && this.preloadedDigestFragment(backbone.fragment, backbone.index),
        preloadedInsert: insert && this.preloadedDigestFragment(insert.fragment, insert.index),
      });
    });
    this.setDigestLigate(null, DIGEST_LIGATE_NEEDS_TWO);
    this.syncDigestLigateShown();
  }

  private syncDigestLigateShown(): void {
    for (const el of [this.ligateBtn, this.ligateHintEl]) if (el) el.style.visibility = this.digestLigateShown ? "" : "hidden";
  }

  /** `reason` left out keeps the hint's current words, so a pending preview does not flicker it. */
  private setDigestLigate(pair: DigestLigatePair | null, reason?: string): void {
    this.ligatePair = pair;
    if (!this.ligateBtn) return;
    this.ligateBtn.disabled = !pair;
    const hint = this.ligateHintEl;
    if (hint && (pair || reason || !hint.textContent)) hint.setText(pair ? "" : reason ?? DIGEST_LIGATE_NEEDS_ROLES);
    // One filled button: Save digest result until Ligate can act.
    this.footerActionsEl?.querySelector(".molbio-modal-footer-action[data-footer-slot=\"primary\"]")
      ?.toggleClass("mod-cta", !pair);
  }

  private *buildDigestLigationRole(
    parent: HTMLElement,
    role: "backbone" | "insert",
    selection: { fragment: DigestFragment; index: number } | null,
    fragments: DigestFragment[],
    selectedEnzymes: Enzyme[],
  ): Generator<void> {
    const item = parent.createDiv({ cls: "molbio-digest-ligation-role" });
    const controlId = nextDigestControlId(`digest-ligation-${role}`);
    item.createEl("label", {
      cls: "molbio-digest-ligation-role-name",
      text: role === "backbone" ? "Backbone" : "Insert",
      attr: { for: controlId },
    });
    const select = item.createEl("select", {
      cls: "molbio-digest-ligation-role-select",
      attr: {
        id: controlId,
        name: `digest-ligation-${role}`,
        "aria-label": `Choose a digest fragment as ${role}`,
      },
    });
    // Detached construction only: one default-selection pass after all rows.
    select.multiple = true;
    const choices = this.digestChoiceHost(select);
    const placeholder = choices.createEl("option", {
      text: `Choose ${role}…`,
    });
    placeholder.value = "";
    for (let index = 0; index < fragments.length; index++) {
      const fragment = fragments[index];
      if (!fragment.sequence) continue;
      const key = digestFragmentKey(fragment);
      const option = choices.createEl("option", {
        text: `Digest fragment ${index + 1} · ${formatBp(fragment.length)} bp · ${formatBp(fragment.start)}..${formatBp(fragment.end)}`,
      });
      option.value = key;
      const otherKey = role === "backbone"
        ? this.ligationRoleSelection.insertKey
        : this.ligationRoleSelection.backboneKey;
      option.disabled = key === otherKey;
      if (selection && key === digestFragmentKey(selection.fragment)) option.selected = true;
      if (index % 16 === 15) yield;
    }
    if (choices === select) select.multiple = false;
    select.addEventListener("change", () => {
      const hadFocus = select.ownerDocument.activeElement === select;
      if (role === "backbone") this.ligationRoleSelection.backboneKey = select.value || null;
      else this.ligationRoleSelection.insertKey = select.value || null;
      this.rerenderDigestFragmentReview(fragments, selectedEnzymes, hadFocus ? role : undefined);
    });
  }

  /** Keep genome option trees out of the atomic result swap. Attaching tens
   * of thousands of descendants at once would turn publication into a long
   * task even though their construction was sliced. */
  private digestChoiceHost(select: HTMLSelectElement): HTMLElement {
    if (this.plasmid.length <= 20_000) return select;
    const choices = document.createElement("div");
    (this.stagedDigestChoices ??= new WeakMap()).set(select, choices);
    select.hidden = true;
    return choices;
  }

  private *attachDigestChoices(table: HTMLElement): Generator<void> {
    for (const select of Array.from(table.querySelectorAll<HTMLSelectElement>("select"))) {
      const choices = this.stagedDigestChoices?.get(select);
      if (!choices) continue;
      let added = 0;
      while (choices.firstChild) {
        select.appendChild(choices.firstChild);
        if (++added % 16 === 0) yield;
      }
      select.multiple = false;
      select.hidden = false;
      this.stagedDigestChoices.delete(select);
      yield;
    }
  }

  private *detachDigestChoices(table: HTMLElement): Generator<void> {
    for (const select of Array.from(table.querySelectorAll<HTMLSelectElement>("select"))) {
      if (select.options.length <= 1024) continue;
      select.hidden = true;
      select.multiple = true;
      let removed = 0;
      while (select.firstChild) {
        select.firstChild.remove();
        if (++removed % 16 === 0) yield;
      }
    }
  }

  private findSelectedDigestFragment(
    fragments: DigestFragment[],
    key: string | null,
  ): { fragment: DigestFragment; index: number } | null {
    if (!key) return null;
    const index = fragments.findIndex((fragment) => digestFragmentKey(fragment) === key);
    return index >= 0 ? { fragment: fragments[index], index } : null;
  }

  private rerenderDigestFragmentReview(
    fragments: DigestFragment[],
    selectedEnzymes: Enzyme[],
    refocusRole?: "backbone" | "insert",
  ): void {
    // A keyboard role change replaces its own picker: focus returns to the new one once it is attached and enabled,
    // and only if focus is still unclaimed (a redraw that finishes late never takes it back from where a person went).
    const doc = this.tableEl.ownerDocument;
    // Focus that went to a control outside the table while the redraw was pending is theirs: it is not taken back,
    // also after a click on something that cannot take focus left it on the page body.
    let claimed = false;
    const onFocusIn = (event: Event): void => {
      if (!this.tableEl.contains(event.target as Node | null)) claimed = true;
    };
    doc?.addEventListener("focusin", onFocusIn, true);
    const release = (): void => doc?.removeEventListener("focusin", onFocusIn, true);
    const refocus = (): void => {
      release();
      const active = doc?.activeElement;
      const unclaimed = !claimed && (!active || active === doc.body || this.tableEl.contains(active));
      if (refocusRole && unclaimed) this.tableEl.querySelector<HTMLSelectElement>(`select[name="digest-ligation-${refocusRole}"]`)?.focus({ preventScroll: true });
    };
    // A role changes only the review/table. Keep the lane and its bars.
    if (this.plasmid.length > 20_000 || fragments.length > 40) {
      const target = this.tableEl;
      const detached = target.cloneNode(false) as HTMLElement;
      const renderGeneration = this.digestRenderGeneration;
      const reviewGeneration = this.digestReviewGeneration = (this.digestReviewGeneration ?? 0) + 1;
      const current = (): boolean => renderGeneration === this.digestRenderGeneration
        && reviewGeneration === this.digestReviewGeneration;
      target.inert = true;
      target.setAttribute("aria-busy", "true");
      void this.runDigestBuild(this.buildTable(fragments, selectedEnzymes, detached), current).then(async (ready) => {
        if (!ready || !current()) return;
        if (this.plasmid.length > 20_000 && !await this.runDigestBuild(this.detachDigestChoices(target), current)) return;
        target.replaceChildren(...Array.from(detached.childNodes));
        if (this.plasmid.length > 20_000 && !await this.runDigestBuild(this.attachDigestChoices(target), current)) return;
        this.linkDigestGelAndFragmentRows();
        target.inert = false;
        target.removeAttribute("aria-busy");
        refocus();
      }).catch(() => { if (current()) this.failDigestPreview(); }).finally(release);
      return;
    }
    this.tableEl.empty();
    this.renderTable(fragments, selectedEnzymes);
    refocus();
  }

  /** The digest's other fragments with sequence, offered to Ligation for the open role. */
  private otherDigestFragments(fragments: DigestFragment[], except: number): PreloadedFragment[] {
    return fragments.flatMap((fragment, index) =>
      index !== except && fragment.sequence ? [this.preloadedDigestFragment(fragment, index)] : []);
  }

  private openDigestLigation(options: LigationModalOptions): void {
    if (this.handoffInFlight) return;
    if (!this.ligationSourceSnapshot) {
      notify.warn("The digest inputs changed; run the digest again and select a fragment.");
      return;
    }
    this.handoffInFlight = true;
    void import("./ligation-modal")
      .then(({ LigationModal }) => {
        if (!this.contentEl.isConnected) return;
        this.closeNow();
        new LigationModal(this.app, options).open();
      })
      .catch((error) => {
        notify.error("Open ligation", error);
      })
      .finally(() => {
        this.handoffInFlight = false;
      });
  }

  private preloadedDigestFragment(fragment: DigestFragment, index: number,
    enzymeNames = this.selectedDigestEnzymes().map((enzyme) => enzyme.name)): PreloadedFragment {
    return {
      name: `${this.plasmid.name}-fragment-${index + 1}`,
      fragmentNumber: index + 1,
      sequence: fragment.sequence!,
      topology: "linear",
      sourceFile: this.file,
      sourceSnapshot: this.ligationSourceSnapshot ?? undefined,
      digestEnzymes: enzymeNames,
      methylationContext: this.methylationContext,
      hostMethylation: this.hostMethylation,
      endEnzymes: fragment.endEnzymes,
      endDetails: fragment.endDetails,
      features: this.plasmid.features,
      parentPlasmidLength: this.plasmid.length,
      parentStart: fragment.start,
      parentEnd: fragment.end,
      parentTopology: this.plasmid.topology,
    };
  }

  private renderTable(fragments: DigestFragment[], selectedEnzymes: Enzyme[]): void {
    for (const _ of this.buildTable(fragments, selectedEnzymes, this.tableEl)) { /* synchronous small preview */ }
    this.linkDigestGelAndFragmentRows();
  }

  private *buildTable(fragments: DigestFragment[], selectedEnzymes: Enzyme[], wrap: HTMLElement): Generator<void> {
    const releaseAssessments = yield* this.buildReleaseReview(wrap, fragments, selectedEnzymes);
    const table = wrap.createEl("table", { cls: "molbio-digest-fragment-table" });

    // Header
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    for (const col of ["#", "Length (bp)", "Role", "Position", "5' end", "3' end", "Actions"]) {
      const th = headerRow.createEl("th", { text: col, attr: { scope: "col" } });
      // The Role column has its widest chip's width before any role is set, in any font, so setting one moves nothing.
      if (col === "Role") th.createSpan({ cls: "molbio-digest-role-label molbio-digest-role-sizer", text: "Backbone", attr: { "aria-hidden": "true" } });
    }

    // fragments are already sorted by length desc from simulateDigest
    const renderRow = (tbody: HTMLElement, idx: number): void => {
      const frag = fragments[idx];
      const fragmentKey = digestFragmentKey(frag);
      const releaseAssessment = releaseAssessments.get(fragmentKey);
      const isBackbone = this.ligationRoleSelection.backboneKey === fragmentKey;
      const isInsert = this.ligationRoleSelection.insertKey === fragmentKey;
      const fragmentRowId = nextDigestControlId("digest-fragment-row");
      const fragmentSummary = `Fragment ${idx + 1}: ${formatBp(frag.length)} bp, ${formatBp(frag.start)}..${formatBp(frag.end)}`;
      const tr = tbody.createEl("tr", {
        cls: [
          "molbio-digest-fragment-row",
          releaseAssessment?.status === "likely" ? "is-release-candidate" : "",
          isBackbone ? "is-ligation-backbone" : "",
          isInsert ? "is-ligation-insert" : "",
        ].filter(Boolean).join(" "),
        attr: {
          id: fragmentRowId,
          "data-frag": String(idx),
          "data-frag-index": String(idx),
          "data-fragment-summary": fragmentSummary,
          "data-fragment-key": fragmentKey,
          ...(isBackbone ? { "data-ligation-role-backbone": "true" } : {}),
          ...(isInsert ? { "data-ligation-role-insert": "true" } : {}),
          tabindex: "-1",
        },
      });

      const indexCell = tr.createEl("td");
      indexCell.createSpan({ text: String(idx + 1) });
      indexCell.createSpan({ cls: "molbio-sr-only molbio-digest-fragment-row-label", text: fragmentSummary });
      if (releaseAssessment?.status === "likely") {
        indexCell.createSpan({
          cls: "molbio-digest-release-match-label",
          text: "Likely release",
          attr: {
            "aria-label": `Likely release fragment. ${releaseAssessment.rationale}`,
          },
        });
      }
      const lengthCell = tr.createEl("td", { cls: "molbio-digest-fragment-length-cell" });
      lengthCell.createSpan({ cls: "molbio-digest-fragment-length-value", text: formatBp(frag.length) });
      const roleCell = tr.createEl("td", { cls: "molbio-digest-role-cell" });
      if (isBackbone || isInsert) {
        roleCell.createSpan({
          cls: "molbio-digest-role-label",
          text: isBackbone ? "Backbone" : "Insert",
        });
      }
      const positionCell = tr.createEl("td", {
        text: `${formatBp(frag.start)}..${formatBp(frag.end)}`,
      });
      this.renderDigestEndCell(tr.createEl("td"), frag.endDetails.fivePrime, frag.endEnzymes.fivePrime);
      this.renderDigestEndCell(tr.createEl("td"), frag.endDetails.threePrime, frag.endEnzymes.threePrime);

      const features = digestFragmentFeatureSummary(this.plasmid, frag);
      if (features && features !== "—") positionCell.createDiv({ cls: "molbio-modal-hint", text: features });
      const actionsTd = tr.createEl("td", { cls: "molbio-digest-actions" });
      let noSequenceReasonEl: HTMLElement | null = null;
      const disableForMissingSequence = (btn: HTMLButtonElement): void => {
        if (!noSequenceReasonEl) {
          noSequenceReasonEl = actionsTd.createDiv({
            cls: "molbio-sr-only molbio-disabled-reason molbio-digest-action-reason",
            text: "Add a sequence to enable fragment actions.",
          });
        }
        setButtonDisabledReason(btn, true, "No sequence attached.", noSequenceReasonEl);
        btn.removeAttribute("title");
      };
      const actionsCluster = actionsTd.createDiv({ cls: "molbio-digest-actions-cluster" });
      actionsCluster.setAttribute("aria-label", `Fragment ${idx + 1} actions`);

      const copyBtn = createDigestRowActionButton(
        actionsCluster,
        "Copy",
        "molbio-digest-action-btn molbio-digest-row-copy-btn",
        `Copy sequence for fragment ${idx + 1}`,
        "copy",
      );
      if (!frag.sequence) {
        disableForMissingSequence(copyBtn);
      } else {
        copyBtn.addEventListener("click", () => {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            copyStandaloneExport(this.app, frag.sequence!, [this.file.path])
              .then(() => notify.copied("fragment sequence"))
              .catch(() => notify.copyFailed("manual"));
          } else {
            notify.copyFailed("no-api");
          }
        });
      }

      const moreSummary = actionsCluster.createEl("button", {
        cls: "molbio-digest-action-menu-summary molbio-digest-row-more-btn",
        attr: {
          type: "button",
          "aria-label": `More actions for fragment ${idx + 1}`,
          "aria-haspopup": "menu",
        },
      });
      // The menu says what it is: the word and the menu's chevron, beside Copy's icon and word.
      moreSummary.createSpan({ cls: "molbio-digest-action-label", text: "More" });
      const moreIcon = moreSummary.createSpan({ cls: "molbio-digest-action-icon", attr: { "aria-hidden": "true" } });
      setIcon(moreIcon, "chevron-down");
      const morePanel = document.createElement("div");

      const transBtn = createDigestRowActionButton(
        morePanel,
        "Translate",
        "molbio-digest-action-btn molbio-digest-action-menu-item molbio-digest-row-action-item",
        `Translate fragment ${idx + 1}`,
        "languages",
      );
      if (!frag.sequence) {
        disableForMissingSequence(transBtn);
      } else {
        transBtn.addEventListener("click", () => {
          this.closeFragmentActionMenu();
          const protein = translate(frag.sequence!, { frame: 0, stopAtStop: true });
          new BioResultModal({
            app: this.app,
            sourcePaths: [this.file.path],
            title: `Fragment ${idx + 1} translation`,
            subtitle: `${formatBp(frag.length)} bp \u00b7 ${formatBp(frag.start)}..${formatBp(frag.end)} \u00b7 frame +1 \u00b7 stops at the first stop codon`,
            subtitleDetail: "Translation starts at the first base of the fragment, so another frame or a later open reading frame is not shown. To scan every frame, run Analyze: Find open reading frames (ORFs) on the whole plasmid.",
            content: protein.length > 0
              ? protein
              : "Nothing to show: frame +1 starts with a stop codon,\nor the fragment is shorter than three bases.",
            ...(protein.length > 0 ? { groupEvery: 10 } : {}),
          }).open();
        });
      }

      const fragName = `${this.plasmid.name}-fragment-${idx + 1}`;

      const createNoteBtn = createDigestRowActionButton(
        morePanel, "Create note", "molbio-digest-action-btn molbio-digest-action-menu-item",
        `Create note for fragment ${idx + 1}`, "file-plus",
      );
      if (!frag.sequence) {
        disableForMissingSequence(createNoteBtn);
      } else {
        createNoteBtn.addEventListener("click", () => {
          this.closeFragmentActionMenu();
          void (async () => {
            const requested = await promptDialog(this.app, {
              title: "Name digest fragment", initialValue: fragName,
              message: "Name the fragment before creating its note.", submitText: "Create note",
            });
            if (!requested) return;
            try {
              const snapshot = this.ligationSourceSnapshot;
              if (!snapshot) throw new Error("The digest inputs changed; run the digest again before saving a fragment.");
              const features = clipPlasmidFeaturesToDigestFragment(this.plasmid, frag, `${snapshot.path}:${snapshot.revision}`);
              const record = savedDigestFragmentRecord(frag, {
                path: snapshot.path, revision: snapshot.revision, ...(snapshot.id ? { id: snapshot.id } : {}),
              }, this.plasmid, selectedEnzymes.map((enzyme) => enzyme.name));
              const { file, naming } = await createGeneratedOutputFile(
                this.app, requested,
                cloningProductNamingOptions(this.file.path, { fallback: "digest-fragment" }, this.app),
                (name) => applyCloningNoteMetadataUpdates(buildCloningProductNote({
                  name: outputIdentityName(name), length: frag.length, topology: frag.topology,
                  sequence: frag.sequence!, features,
                }, { mode: "created", source: "restriction digest", sourceNoteName: this.file.path,
                  parentNoteNames: [this.file.path], sourcePrivate: snapshot.isPrivate }), {
                  "molbio-digest-fragment": record,
                  "molbio-source-revisions": [record.source],
                }),
                {
                  // The fragment's bases and features come from the digest's
                  // captured input. Refuse to write them if the source note
                  // no longer holds that input (edited, moved, or unreadable).
                  validateBeforeAttempt: async () => {
                    const assessment = await this.digestSourceAssessment(true);
                    if (assessment.state !== "current") throw new DigestSourceNotCurrentError(assessment);
                  },
                },
              );
              if (file instanceof TFile) await openCloningProduct(this.app, file);
              notify.ok(`Created ${naming.filePath}`);
            } catch (error) {
              if (error instanceof DigestSourceNotCurrentError) {
                this.notifyDigestSourceNotCurrent(`Fragment ${idx + 1}`, error.assessment);
              } else {
                notify.error("Create digest fragment", error);
              }
            }
          })();
        });
      }

      const insert = goldenGateDigestInsert(frag, this.plasmid.sequence ?? "");
      if (insert && frag.sequence) {
        const use = createDigestRowActionButton(morePanel, "Use in Golden Gate",
          "molbio-digest-action-btn molbio-digest-action-menu-item", `Use fragment ${idx + 1} in Golden Gate`, "link-2");
        use.addEventListener("click", () => void withBusyButton(use, "Opening…", async () => {
          this.closeFragmentActionMenu();
          const snapshot = this.ligationSourceSnapshot;
          const assessment = await this.digestSourceAssessment(true);
          if (assessment.state !== "current") { this.notifyDigestSourceNotCurrent("Golden Gate insert", assessment); return; }
          if (!snapshot) { notify.warn("Recompute the digest to confirm the fragment source."); return; }
          try {
            openGoldenGateInsert(this.app, await import("./golden-gate-modal"), this.file.path, insert,
              { sequence: frag.sequence!, sourceRevision: snapshot.revision });
            this.closeNow();
          } catch (error) { notify.error("Open Golden Gate", error); }
        }));
      }
      const ligHandoffBtn = createDigestRowActionButton(
        morePanel,
        "Ligate as insert",
        "molbio-digest-handoff-btn molbio-digest-action-menu-item molbio-digest-row-action-item",
        `Use fragment ${idx + 1} as insert in a new ligation`,
        "link-2",
      );
      if (!frag.sequence) {
        disableForMissingSequence(ligHandoffBtn);
      } else {
        ligHandoffBtn.addEventListener("click", () => {
          this.closeFragmentActionMenu();
          this.openDigestLigation({
            digestFragments: this.otherDigestFragments(fragments, idx),
            preloadedInsert: this.preloadedDigestFragment(frag, idx),
          });
        });
      }

      const backboneHandoffBtn = createDigestRowActionButton(
        morePanel,
        "Ligate as backbone",
        "molbio-digest-handoff-btn molbio-digest-action-menu-item molbio-digest-row-action-item",
        `Use fragment ${idx + 1} as backbone in a new ligation`,
        "circle-dot",
      );
      if (!frag.sequence) {
        disableForMissingSequence(backboneHandoffBtn);
      } else {
        backboneHandoffBtn.addEventListener("click", () => {
          this.closeFragmentActionMenu();
          this.openDigestLigation({
            preloadedBackbone: this.preloadedDigestFragment(frag, idx),
            digestFragments: this.otherDigestFragments(fragments, idx),
          });
        });
      }

      const gibHandoffBtn = createDigestRowActionButton(
        morePanel,
        "Gibson",
        "molbio-digest-handoff-btn molbio-digest-action-menu-item molbio-digest-row-action-item",
        `Use fragment ${idx + 1} in a new Gibson assembly`,
        "combine",
      );
      if (!frag.sequence) {
        disableForMissingSequence(gibHandoffBtn);
      } else {
        gibHandoffBtn.addEventListener("click", () => {
          if (this.handoffInFlight) return;
          this.closeFragmentActionMenu();
          if (this.plasmid.multipart) { notify.warn(MULTIPART_TRANSFORM_REFUSAL); return; }
          const snapshot = this.ligationSourceSnapshot;
          if (!snapshot) {
            notify.warn("The digest inputs changed; run the digest again and select a fragment.");
            return;
          }
          const features = clipPlasmidFeaturesToDigestFragment(this.plasmid, frag,
            `${snapshot.path}:${snapshot.revision}`);
          this.handoffInFlight = true;
          void import("./gibson-assembly-modal")
            .then(({ GibsonAssemblyModal }) => {
              if (!this.contentEl.isConnected) return;
              this.closeNow();
              new GibsonAssemblyModal(this.app, {
                preloadedFragments: [
                  {
                    name: fragName,
                    sequence: frag.sequence!,
                    sourceFile: this.file,
                    sourceSnapshot: snapshot,
                    sourceRegion: { kind: "range", start: frag.start, end: frag.end },
                    sourceOrientation: "forward",
                    isDigestFragment: true,
                    ...(features.length > 0 ? { features } : {}),
                  },
                ],
              }).open();
            })
            .catch((error) => {
              notify.error("Open Gibson assembly", error);
            })
            .finally(() => {
              this.handoffInFlight = false;
            });
        });
      }
      moreSummary.addEventListener("click", () => this.openFragmentActionMenu(moreSummary, morePanel));
    };
    yield* this.buildDigestRowWindow(table, fragments.length, 7, 56, "Fragments", renderRow);
    // Results first: ligation roles follow the fragments they choose from.
    yield* this.buildLigationPairReview(wrap, fragments, selectedEnzymes);
  }

  /** Keep bulk DOM/layout proportional to a viewport, not the digest size.
   * Rows wrap to different heights in a narrow column, so each row counts
   * the height it measured when last drawn, and `rowHeight` until then. */
  private *buildDigestRowWindow(
    table: HTMLElement, count: number, columns: number, rowHeight: number, label: string,
    renderRow: (body: HTMLElement, index: number) => void,
    initialIndex = 0,
  ): Generator<void> {
    const windowSize = 16;
    const windowed = count > 40;
    table.setAttribute("aria-rowcount", String(count + 1));
    const viewport = windowed ? document.createElement("div") : null;
    if (viewport) {
      viewport.className = "molbio-digest-row-window";
      viewport.tabIndex = 0;
      viewport.setAttribute("role", "region");
      viewport.setAttribute("aria-label", `${label}, ${count} rows. Use arrow keys, Page Up, Page Down, Home or End to navigate.`);
      table.before(viewport);
      viewport.appendChild(table);
    }
    let first = windowed ? Math.max(0, Math.min(count - windowSize, initialIndex - 2)) : 0;
    let pendingFirst: number | null = null;
    let requestedFocus: number | undefined;
    let pageGeneration = 0;
    const generation = this.digestRenderGeneration;
    const heights: number[] = [];
    const top = (index: number): number => {
      let y = 0;
      for (let i = 0; i < index; i++) y += heights[i] ?? rowHeight;
      return y;
    };
    const measure = (): void => {
      for (const row of Array.from(body.children) as HTMLElement[]) {
        if (row.dataset.rowIndex && row.offsetHeight) heights[Number(row.dataset.rowIndex)] = row.offsetHeight;
      }
    };
    const spacer = (body: HTMLElement, height: number): void => {
      if (height <= 0) return;
      const row = body.createEl("tr", { cls: "molbio-digest-row-spacer", attr: { "aria-hidden": "true" } });
      const cell = row.createEl("td", { cls: "molbio-digest-spacer-cell", attr: { colspan: String(columns) } });
      cell.style.height = `${height}px`;
    };
    function* buildRows(body: HTMLElement, start: number): Generator<void> {
      const end = windowed ? Math.min(count, start + windowSize) : count;
      if (windowed) spacer(body, top(start));
      for (let index = start; index < end; index++) {
        renderRow(body, index);
        const row = body.lastElementChild as HTMLElement;
        row.setAttribute("aria-rowindex", String(index + 2));
        row.dataset.rowIndex = String(index);
        if (windowed) row.style.height = `${rowHeight}px`;
        yield;
      }
      if (windowed) spacer(body, top(count) - top(end));
    }
    let body = table.createEl("tbody");
    yield* buildRows(body, first);
    if (!viewport) return;
    const move = async (start: number, focusIndex?: number): Promise<void> => {
      start = Math.max(0, Math.min(count - windowSize, start));
      if (focusIndex !== undefined) requestedFocus = focusIndex;
      if (start === pendingFirst) return;
      pendingFirst = start;
      const page = ++pageGeneration;
      const current = (): boolean => page === pageGeneration && generation === this.digestRenderGeneration && table.isConnected;
      const focus = (): void => {
        if (requestedFocus !== undefined) body.querySelector<HTMLElement>(`[data-row-index="${requestedFocus}"]`)?.focus({ preventScroll: true });
        requestedFocus = undefined;
        pendingFirst = null;
      };
      if (!current()) return;
      if (start === first) { focus(); return; }
      const next = document.createElement("tbody");
      try {
        if (!await this.runDigestBuild(buildRows(next, start), current) || !current()) return;
        this.closeFragmentActionMenu();
        // Rows drawn for the first time above the old window can differ from
        // their estimate: keep the old first row where it was on screen, or
        // bring a revealed row into view at its measured place.
        const anchor = first;
        const before = top(anchor);
        body.replaceWith(next);
        body = next;
        first = start;
        measure();
        viewport.scrollTop = requestedFocus === undefined
          ? viewport.scrollTop + top(anchor) - before
          : top(Math.max(0, requestedFocus - 2));
        this.linkDigestGelAndFragmentRows();
        focus();
      } catch {
        // Keep the previous usable window if a row action cannot be built.
        if (page === pageGeneration) pendingFirst = null;
      }
    };
    viewport.addEventListener("scroll", () => {
      measure();
      let index = 0;
      for (let y = viewport.scrollTop; index < count - 1 && y >= (heights[index] ?? rowHeight); index++) y -= heights[index] ?? rowHeight;
      void move(index - 2);
    });
    const reveal = (index: number): void => {
      index = Math.max(0, Math.min(count - 1, index));
      viewport.scrollTop = top(Math.max(0, index - 2));
      void move(Math.max(0, index - 2), index);
    };
    viewport.addEventListener("molbio-digest-reveal", (event) => reveal((event as CustomEvent<number>).detail));
    viewport.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      if (target.closest("input, select, textarea")) return;
      const row = target.closest<HTMLElement>("[data-row-index]");
      const index = row ? Number(row.dataset.rowIndex) : first;
      const next = event.key === "End" ? count - 1 : event.key === "Home" ? 0
        : event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1
        : event.key === "PageDown" ? index + 6 : event.key === "PageUp" ? index - 6 : null;
      if (next === null) return;
      event.preventDefault();
      reveal(next);
    });
  }

  private linkDigestGelAndFragmentRows(): void {
    this.gelLinkListeners?.abort();
    this.gelLinkListeners = new AbortController();
    const { signal } = this.gelLinkListeners;
    const gelBars = Array.from(this.gelEl.querySelectorAll<SVGElement>(".molbio-digest-gel-bar[data-frags]"));
    // The fragment table/window is a direct result child. Do not search the
    // two complete ligation option lists just to link the sixteen drawn rows.
    const rowsHost = this.tableEl.querySelector(":scope > .molbio-digest-fragment-table, :scope > .molbio-digest-row-window")
      ?? this.tableEl;
    const fragmentRows = Array.from(
      rowsHost.querySelectorAll<HTMLElement>(".molbio-digest-fragment-row[data-frag-index]"),
    );
    const actionRows = Array.from(
      rowsHost.querySelectorAll<HTMLElement>(".molbio-digest-fragment-action-row[data-frag-index]"),
    );
    if (gelBars.length === 0 || fragmentRows.length === 0) return;

    const rowsByIndex = new Map<string, HTMLElement>();
    for (const row of fragmentRows) {
      const index = row.getAttribute("data-frag-index");
      if (index) rowsByIndex.set(index, row);
    }

    const indexesFor = (el: Element): string[] =>
      (el.getAttribute("data-frags") ?? el.getAttribute("data-frag") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

    const clearLinkedState = (): void => {
      clearObsidianTooltips();
      for (const bar of gelBars) bar.classList.remove("is-linked");
      for (const row of fragmentRows) row.classList.remove("is-gel-linked");
    };

    const showLinkedState = (indexes: string[]): void => {
      clearObsidianTooltips();
      clearLinkedState();
      const activeIndexes = new Set(indexes);
      for (const row of fragmentRows) {
        const index = row.getAttribute("data-frag-index");
        if (index && activeIndexes.has(index)) {
          row.classList.add("is-gel-linked");
        }
      }
      for (const bar of gelBars) {
        if (indexesFor(bar).some((index) => activeIndexes.has(index))) {
          bar.classList.add("is-linked");
        }
      }
    };

    for (const bar of gelBars) {
      const indexes = indexesFor(bar);
      if (indexes.length === 0) continue;
      const rowIds = indexes.map((index) => rowsByIndex.get(index)?.id).filter(Boolean);
      if (rowIds.length > 0) bar.setAttribute("aria-controls", rowIds.join(" "));
      else bar.removeAttribute("aria-controls");
      const show = (): void => showLinkedState(indexes);
      bar.addEventListener("pointerenter", show, { signal });
      bar.addEventListener("pointerleave", clearLinkedState, { signal });
      bar.addEventListener("focus", show, { signal });
      bar.addEventListener("blur", clearLinkedState, { signal });
      bar.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        const row = rowsByIndex.get(indexes[0]);
        if (row) row.focus({ preventScroll: true });
        else this.tableEl.querySelector(".molbio-digest-row-window")?.dispatchEvent(
          new CustomEvent("molbio-digest-reveal", { detail: Number(indexes[0]) }),
        );
      }, { signal });
    }

    for (const row of fragmentRows) {
      const index = row.getAttribute("data-frag-index");
      if (!index) continue;
      const show = (): void => showLinkedState([index]);
      row.addEventListener("pointerenter", show, { signal });
      row.addEventListener("pointerleave", clearLinkedState, { signal });
      row.addEventListener("focusin", show, { signal });
      row.addEventListener("focusout", (ev: FocusEvent) => {
        if (ev.relatedTarget instanceof Node && row.contains(ev.relatedTarget)) return;
        clearLinkedState();
      }, { signal });
    }

    for (const row of actionRows) {
      const index = row.getAttribute("data-frag-index");
      if (!index) continue;
      const show = (): void => showLinkedState([index]);
      row.addEventListener("focusin", show, { signal });
      row.addEventListener("focusout", (ev: FocusEvent) => {
        if (ev.relatedTarget instanceof Node && row.contains(ev.relatedTarget)) return;
        clearLinkedState();
      }, { signal });
    }
  }

  private closeFragmentActionMenu(): void {
    clearObsidianTooltips();
    const menu = this.activeFragmentActionMenu;
    this.activeFragmentActionMenu = null;
    menu?.hide();
  }

  /**
   * Fragment actions open in an Obsidian menu outside the result scroller.
   */
  private openFragmentActionMenu(trigger: HTMLElement, actions: HTMLElement): void {
    const rect = trigger.getBoundingClientRect();
    this.closeFragmentActionMenu();
    const menu = new Menu();
    for (const button of Array.from(actions.querySelectorAll<HTMLButtonElement>("button"))) {
      const pressed = button.getAttribute("aria-pressed");
      menu.addItem((item) => {
        item
          .setTitle(button.querySelector(".molbio-digest-action-label")?.textContent ?? button.textContent ?? "Action")
          .setDisabled(button.disabled)
          .onClick(() => button.click());
        if (button.dataset.icon) item.setIcon(button.dataset.icon);
        if (pressed !== null) item.setChecked(pressed === "true");
      });
    }
    menu.onHide(() => {
      trigger.setAttribute("aria-expanded", "false");
      if (this.activeFragmentActionMenu === menu) this.activeFragmentActionMenu = null;
    });
    this.activeFragmentActionMenu = menu;
    trigger.setAttribute("aria-expanded", "true");
    menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, trigger.ownerDocument);
  }

  private renderDigestEndCell(cell: HTMLElement, detail: DigestEndDetail | null, fallbackEnzyme: string | null): void {
    cell.addClass("molbio-digest-end-cell");
    if (!detail) {
      cell.setAttribute("data-overhang-kind", "natural");
      cell.setAttribute("data-type-iis", "false");
      cell.createSpan({ cls: "molbio-digest-end-empty", text: fallbackEnzyme ?? "\u2014" });
      appendDigestEndSrLabel(cell, fallbackEnzyme ? `${fallbackEnzyme}; cut chemistry unavailable` : "Natural molecule end");
      return;
    }

    appendDigestEndSrLabel(cell, formatDigestEndAccessibilityLabel(detail, fallbackEnzyme));

    const options = digestEndDetailOptions(detail);
    const hasTypeIIs = options.some((option) => option.typeIIs);
    const visualKind = digestEndVisualKind(detail);
    cell.setAttribute("data-overhang-kind", visualKind);
    cell.setAttribute("data-type-iis", hasTypeIIs ? "true" : "false");
    const enzymeText = options.map((option) => option.enzyme).join(" + ");
    cell.createSpan({ cls: "molbio-digest-end-enzyme", text: enzymeText });
    cell.createSpan({
      cls: `molbio-digest-end-type molbio-digest-end-type--${visualKind}`,
      text: formatDigestEndType(detail),
    });
    if (hasTypeIIs) {
      cell.createSpan({
        cls: "molbio-digest-end-context",
        text: "outside motif",
      });
    }
    // The nick coordinates show once, in Cut locations beside the
    // site that makes them. A fragment end names its enzyme and end type,
    // which is what ligation compatibility reads; its screen-reader label
    // still carries the coordinates.
  }

  // ──────────────────────────────────────────────────────────────────────────
  // FASTA export
  // ──────────────────────────────────────────────────────────────────────────

  private copyAllAsFasta(): void {
    if (this.selectedEnzymes.size === 0) {
      notify.warn("No enzymes selected.");
      return;
    }

    const enzymes = this.selectedDigestEnzymes();
    const result = simulateDigest(this.plasmid, {
      enzymes,
      methylationContext: this.methylationContext,
      hostMethylation: this.hostMethylation,
    });

    const fasta = (privacy: StandaloneExportPrivacy): string => {
      const lines: string[] = [];
      result.fragments.forEach((frag, idx) => {
        const header = [
          `>${privacy.label(this.plasmid.name)}_frag_${idx + 1}`,
          `length_${frag.length}`,
          `start_${frag.start}`,
          `end_${frag.end}`,
        ].join("_");
        lines.push(header);
        if (frag.sequence) {
          // 60 chars per line
          for (let i = 0; i < frag.sequence.length; i += 60) {
            lines.push(frag.sequence.slice(i, i + 60));
          }
        } else {
          lines.push("(no sequence)");
        }
      });

      return lines.join("\n");
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      copyStandaloneExport(this.app, fasta, [this.file.path])
        .then(() =>
          notify.ok(
            `Copied ${result.fragments.length} fragment${result.fragments.length === 1 ? "" : "s"} as FASTA.`,
          ),
        )
        .catch(() => notify.copyFailed("manual"));
    } else {
      notify.copyFailed("no-api");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CSV export
  // ──────────────────────────────────────────────────────────────────────────

  private async exportCsv(): Promise<void> {
    if (this.selectedEnzymes.size === 0) {
      notify.warn("No enzymes selected.");
      return;
    }

    const snapshot = this.captureDigestSaveSnapshot();
    const { fragments } = snapshot.digest;

    const rows: string[] = [
      "Fragment #,Length (bp),Position,5' end enzyme,5' end type,5' top cut,5' bottom cut,3' end enzyme,3' end type,3' top cut,3' bottom cut",
    ];
    fragments.forEach((frag, idx) => {
      const pos = `${frag.start}..${frag.end}`;
      const five = frag.endEnzymes.fivePrime ?? "";
      const three = frag.endEnzymes.threePrime ?? "";
      const fiveDetail = frag.endDetails.fivePrime;
      const threeDetail = frag.endDetails.threePrime;
      rows.push([
        idx + 1,
        frag.length,
        pos,
        csvCell(five),
        csvCell(formatDigestEndType(fiveDetail)),
        fiveDetail?.topCutPosition ?? "",
        fiveDetail?.bottomCutPosition ?? "",
        csvCell(three),
        csvCell(formatDigestEndType(threeDetail)),
        threeDetail?.topCutPosition ?? "",
        threeDetail?.bottomCutPosition ?? "",
      ].join(","));
    });

    // Keep session artifacts together, away from the source note.
    let csvContent = rows.join("\n");
    try {
      const privacy = await this.privacyForDigest(snapshot);
      csvContent = privacy.text(csvContent);
      const gelBytes = await this.prepareDigestGelImage(snapshot);
      // Session files (CSV, gel PNG) stay together, away from the source note.
      const folder = generatedFolder(this.app, "Exports");
      await ensureGeneratedOutputFolder(this.app, folder);
      const safeStem = sanitizeVaultSegment(`${privacy.label(snapshot.sourceName)}-digest-fragments`, "digest-fragments");
      const desired = `${folder}/${safeStem}.csv`;
      const finalPath = findUnusedVaultPath(this.app, desired);
      await this.readDigestReportSource(snapshot);
      await privacy.assertCurrent();
      const csvFile = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [snapshot.sourceRevision.path] }, { path: finalPath, content: csvContent });
      const rollback = digestOutputRollback(this.app, csvFile, finalPath, csvContent);
      const artifact: DigestReportArtifact = {
        path: finalPath,
        label: "Fragment table (CSV)",
        kind: "table",
        mime: "text/csv",
        sha256: sha256HexFromBytes(new TextEncoder().encode(csvContent)),
      };
      let sourceRecord: { path: string; isPrivate: boolean };
      try {
        sourceRecord = await this.saveDigestExportReport(artifact, snapshot, gelBytes);
      } catch (error) {
        await rollback();
        throw error;
      }
      await this.logDigestExport(finalPath, snapshot);
      this.notifyDigestExport(finalPath, sourceRecord.path, null);
    } catch (err) {
      if (err instanceof StandaloneExportCancelled) return;
      if (err instanceof DigestSourceNotCurrentError) this.notifyDigestSourceNotCurrent("The digest report", err.assessment);
      else notify.error("CSV export", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Gel PNG export
  // ──────────────────────────────────────────────────────────────────────────

  private async exportGelAsPng(): Promise<void> {
    const enzymes = this.selectedDigestEnzymes();
    if (enzymes.length === 0) {
      notify.warn("No gel to export — select enzymes first.");
      return;
    }
    const snapshot = this.captureDigestSaveSnapshot(enzymes);
    try {
      // The exported image is drawn by its own renderer with explicit
      // high-contrast colours, never a clone of the theme-styled preview.
      const artifact = await this.writeDigestGelImage(snapshot);
      // Only the report metadata belongs in the saved record and image cache.
      const { rollback, ...image } = artifact;
      let sourceRecord: { path: string; isPrivate: boolean };
      try {
        sourceRecord = await this.saveDigestExportReport(image, snapshot);
      } catch (error) {
        if (this.digestGelImages.get(snapshot.key) === image) this.digestGelImages.delete(snapshot.key);
        await rollback();
        throw error;
      }
      if (!this.digestGelImages.has(snapshot.key)) this.digestGelImages.set(snapshot.key, image);
      await this.logDigestExport(artifact.path, snapshot);
      this.notifyDigestExport(artifact.path, sourceRecord.path, null);
    } catch (err) {
      if (err instanceof StandaloneExportCancelled) return;
      if (err instanceof DigestSourceNotCurrentError) this.notifyDigestSourceNotCurrent("The digest report", err.assessment);
      else notify.error("Gel PNG export", err);
    }
  }

  private digestResultKeyFor(enzymes: readonly Enzyme[], methylationContext = this.methylationContext): string {
    return JSON.stringify([digestResultKey({
      sourcePath: this.resultSourceRevision.path,
      sourceRevision: this.resultSourceRevision.revision,
      enzymeNames: enzymes.map((enzyme) => enzyme.name),
      methylationContext,
      hostMethylation: this.hostMethylation,
    }), this.previewLadder, this.agarosePercent, enzymes.map((enzyme) => ({ ...enzyme })).sort((a, b) => a.name.localeCompare(b.name))]);
  }

  private captureDigestSaveSnapshot(selectedEnzymes = this.selectedDigestEnzymes()): DigestSaveSnapshot {
    const methylationContext = this.methylationContext;
    const hostMethylation = this.hostMethylation ? { ...this.hostMethylation } : undefined;
    const enzymes = structuredClone(selectedEnzymes);
    // Count from these exact inputs, independent of an in-flight picker scan.
    const sites = findRestrictionSites(this.plasmid.sequence ?? "", enzymes, this.plasmid.topology, { methylationContext, hostMethylation });
    const digest = simulateDigest(this.plasmid, { enzymes, methylationContext, hostMethylation });
    // Like the chip, the report counts the sites the digest cuts; a blocked site is named in its warnings.
    const counts = new Map<string, number>();
    for (const site of sites) {
      if (!isMethylationBlockedSite(site, digest.methylationMode)) counts.set(site.enzyme.name, (counts.get(site.enzyme.name) ?? 0) + 1);
    }
    return freezeDigestSnapshot({
      key: this.digestResultKeyFor(enzymes, methylationContext),
      ladder: this.previewLadder, agarose: this.agarosePercent,
      sourceName: this.plasmid.name,
      sourceTopology: this.plasmid.topology,
      sourceLength: this.plasmid.length,
      sourceRevision: { ...this.resultSourceRevision },
      methylationContext,
      hostMethylation,
      enzymes: enzymes.map((enzyme) => ({ ...enzyme, siteCount: counts.get(enzyme.name) ?? 0 })),
      digest,
    });
  }

  private digestFileStem(snapshot: DigestSaveSnapshot, suffix: string, privacy?: StandaloneExportPrivacy): string {
    const enzymes = snapshot.enzymes;
    const names = enzymes.map((enzyme) => privacy ? privacy.label(enzyme.name) : enzyme.name);
    const enzymePart = names.length === 0 ? "" : names.length <= 3 ? `-${names.join("-")}` : `-${names.length}-enzyme`;
    return sanitizeVaultSegment(`${privacy ? privacy.label(snapshot.sourceName) : snapshot.sourceName}${enzymePart}-${suffix}`, suffix);
  }

  /** Prepare bytes without side effects while rasterization can yield to edits. */
  private digestExportPrivacy?: WeakMap<DigestSaveSnapshot, Promise<StandaloneExportPrivacy>>;
  private privacyForDigest(snapshot: DigestSaveSnapshot): Promise<StandaloneExportPrivacy> {
    const decisions = this.digestExportPrivacy ??= new WeakMap();
    let decision = decisions.get(snapshot);
    if (!decision) {
      decision = prepareStandaloneExport(this.app, [snapshot.sourceRevision.path])
        .then(privacy => prepareDigestReportPrivacy(this.app, snapshot, privacy));
      decisions.set(snapshot, decision);
    }
    return decision;
  }

  private async prepareDigestGelImage(snapshot: DigestSaveSnapshot): Promise<ArrayBuffer> {
    const privacy = await this.privacyForDigest(snapshot);
    return prepareDigestResultGel(snapshot, privacy, (svg, width, height) => this.rasterizeDigestGelSvg(svg, width, height));
  }

  /** Validate immediately before writing the prepared image. */
  private async writeDigestGelImage(
    snapshot: DigestSaveSnapshot, prepared?: ArrayBuffer,
  ): Promise<DigestReportArtifact & { rollback: () => Promise<void> }> {
    const png = prepared ?? await this.prepareDigestGelImage(snapshot);
    const folder = generatedFolder(this.app, "Exports");
    await ensureGeneratedOutputFolder(this.app, folder);
    const privacy = await this.privacyForDigest(snapshot);
    const finalPath = findUnusedVaultPath(this.app, `${folder}/${this.digestFileStem(snapshot, "digest-gel", privacy)}.png`);
    // Rasterization and folder preparation may yield to edits. No artifact
    // reaches the vault until the captured scientific source is current.
    await this.readDigestReportSource(snapshot);
    await privacy.assertCurrent();
    // The vault can retain the supplied buffer. Keep independent bytes for comparison.
    const expected = png.slice(0);
    const file = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [snapshot.sourceRevision.path] }, { path: finalPath, content: png });
    return {
      rollback: digestOutputRollback(this.app, file, finalPath, expected),
      path: finalPath,
      label: "Gel image (PNG)",
      kind: "image",
      mime: "image/png",
      sha256: sha256HexFromBytes(new Uint8Array(expected)),
    };
  }

  /** Rasterize a standalone SVG at 2x onto an opaque white canvas. */
  private async rasterizeDigestGelSvg(svg: string, width: number, height: number): Promise<ArrayBuffer> {
    return rasterizeDigestGelSvg(svg, width, height);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Save digest result
  // ──────────────────────────────────────────────────────────────────────────

  /** Primary action: write the digest report (fragment table + gel) for this exact digest. */
  private async saveDigestResult(): Promise<void> {
    const enzymes = this.selectedDigestEnzymes();
    if (enzymes.length === 0) {
      notify.warn("Select enzymes before saving the digest result.");
      return;
    }
    const snapshot = this.captureDigestSaveSnapshot(enzymes);
    const assessment = await this.digestSourceAssessment();
    if (assessment.state !== "current") {
      this.notifyDigestSourceNotCurrent("The digest result", assessment);
      return;
    }
    try {
      const saved = await this.saveDigestExportReport(null, snapshot);
      if (saved.changed) await logActivity(this.app, this.app.vault.getAbstractFileByPath(saved.path) as TFile, "digest", `Saved digest result ${saved.path.split("/").pop()}`, "user", {
        operationId: "digest",
        sourceRevision: snapshot.sourceRevision,
        inputReferences: [snapshot.sourceRevision.path],
        outputNotePath: saved.path,
        artifactPaths: [saved.path],
        resultStatus: "succeeded",
      });
      await this.refreshLigationSourceAfterActivity(snapshot);
      const fragment = document.createDocumentFragment();
      fragment.append(saved.created
        ? `Saved digest result: ${saved.path.split("/").pop()}. `
        : `Digest result saved in ${saved.path.split("/").pop()}. `);
      fragment.append(this.openReportButton(saved.path));
      notify.actionable(fragment);
    } catch (error) {
      if (error instanceof StandaloneExportCancelled) return;
      if (error instanceof DigestSourceNotCurrentError) this.notifyDigestSourceNotCurrent("The digest result", error.assessment);
      else notify.error("Save digest result", error);
    }
  }

  /** Compare the note on disk with the scientific input this digest used. */
  private async digestSourceAssessment(includeFeatures = false): Promise<ReturnType<typeof assessResultSourceRevision>> {
    const source: ResultSourceRevision = includeFeatures ? { ...this.resultSourceRevision, scope: "plasmid-input-v1",
      revision: captureResultSourceRevision(this.resultSourceRevision.path, this.plasmid).revision } : this.resultSourceRevision;
    try {
      const observations = await readResultSourceObservations(this.app, [source]);
      return assessResultSourceRevision(source, observations.get(resultSourceObservationKey(source)));
    } catch {
      return assessResultSourceRevision(source, { state: "unknown" });
    }
  }

  private notifyDigestSourceNotCurrent(
    subject: string,
    assessment: ReturnType<typeof assessResultSourceRevision>,
  ): void {
    const path = this.resultSourceRevision.path;
    const reason = assessment.state === "changed"
      ? `${this.plasmid.name} changed after this digest was computed.`
      : assessment.state === "missing"
        ? `${path} was moved or deleted after this digest was computed.`
        : `Could not confirm that ${path} still matches this digest.`;
    const fragment = document.createDocumentFragment();
    fragment.append(`${reason} ${subject} was not saved. `);
    if (assessment.state !== "missing") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "molbio-notice-action-btn";
      button.textContent = "Recompute digest";
      button.addEventListener("click", () => {
        this.closeNow();
        void this.reopenWithCurrentSource(this.selectedEnzymeNames());
      });
      fragment.append(button);
    }
    notify.actionable(fragment);
  }

  private openReportButton(reportPath: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "molbio-notice-action-btn";
    button.textContent = "Open report";
    button.addEventListener("click", () => {
      const file = this.app.vault.getAbstractFileByPath(reportPath);
      if (file instanceof TFile) {
        // Finish the dialog's focus/inert teardown before activating the
        // saved report; otherwise it opens underneath the digest overlay.
        this.closeNow();
        void openReceiptFile(this.app, file).catch((err) => notify.error("Open report", err));
      }
    });
    return button;
  }

  private notifyDigestExport(artifactPath: string, reportPath: string | null, reportError: unknown): void {
    if (reportError instanceof DigestSourceNotCurrentError) {
      this.notifyDigestSourceNotCurrent("The digest report", reportError.assessment);
      return;
    }
    if (!reportPath) {
      notify.warn(`Exported ${artifactPath}, but the report could not be saved: ${reportError instanceof Error ? reportError.message : String(reportError)}`);
      return;
    }
    const fragment = document.createDocumentFragment();
    fragment.append(`Exported ${artifactPath.split("/").pop()}. `);
    fragment.append(this.openReportButton(reportPath));
    notify.actionable(fragment);
  }

  private async saveDigestExportReport(
    artifact: DigestReportArtifact | null,
    snapshot: DigestSaveSnapshot,
    preparedGel?: ArrayBuffer,
  ): Promise<{ path: string; isPrivate: boolean; created: boolean; changed: boolean }> {
    const saved = this.exportReportWrite.then(() => this.writeDigestReport(artifact, snapshot, preparedGel));
    this.exportReportWrite = saved.then(() => undefined, () => undefined);
    return saved;
  }

  private async readDigestReportSource(snapshot: DigestSaveSnapshot): Promise<ReturnType<typeof readMolBioFrontmatterFromSource>> {
    const captured = snapshot.sourceRevision;
    let source = "";
    let assessment: ReturnType<typeof assessResultSourceRevision>;
    try {
      const file = this.app.vault.getAbstractFileByPath(captured.path);
      if (!(file instanceof TFile)) throw new DigestSourceNotCurrentError(assessResultSourceRevision(captured, { state: "missing" }));
      const { size, mtime } = file.stat;
      source = await this.app.vault.read(file);
      const block = extractFirstPlasmidBlock(source);
      const parsed = block ? parsePlasmidBlock(block) : null;
      const sameFile = file.path === captured.path && this.app.vault.getAbstractFileByPath(captured.path) === file
        && file.stat.size === size && file.stat.mtime === mtime;
      assessment = assessResultSourceRevision(captured, sameFile && parsed?.ok
        ? { state: "available", revision: captureResultSourceRevision(captured.path, parsed.plasmid, "template-bases-v1").revision }
        : { state: "unknown" });
    } catch (error) {
      if (error instanceof DigestSourceNotCurrentError) throw error;
      assessment = assessResultSourceRevision(captured, { state: "unknown" });
    }
    if (assessment.state !== "current") throw new DigestSourceNotCurrentError(assessment);
    return readMolBioFrontmatterFromSource(source);
  }

  /**
   * Create or refresh the report for one digest identity. Its gel is the image
   * generated for that identity; exports of other enzyme sets never join it.
   */
  private async writeDigestReport(
    artifact: DigestReportArtifact | null,
    snapshot: DigestSaveSnapshot,
    preparedGel?: ArrayBuffer,
  ): Promise<{ path: string; isPrivate: boolean; created: boolean; changed: boolean }> {
    const { key, digest, enzymes } = snapshot;
    const record = this.digestReports.get(key);
    if (!record) {
      const priorGel = this.digestGelImages.get(key);
      const gel = priorGel && this.app.vault.getAbstractFileByPath(priorGel.path) instanceof TFile
        ? priorGel : artifact?.kind === "image" ? artifact : undefined;
      const privacy = await this.privacyForDigest(snapshot);
      const saved = await createDigestResult(this.app, snapshot, {
        privacy,
        beforeWrite: () => this.readDigestReportSource(snapshot),
        preparedGel: gel ? undefined : preparedGel ?? await this.prepareDigestGelImage(snapshot), gel,
        artifacts: artifact ? [artifact] : [],
      }).catch((error) => {
        if (error instanceof CreatedOutputPartialCommitError && "cause" in error) {
          notify.warn(error.message);
          throw error.cause;
        }
        throw error;
      });
      this.digestGelImages.set(key, saved.gel);
      this.digestReports.set(key, { path: saved.path, source: saved.note, artifacts: saved.artifacts, createdAt: saved.createdAt });
      return { ...saved, changed: true };
    }
    // A queued source edit must offer recomputation before the broader
    // privacy snapshot check rejects that same edit with a generic error.
    await this.readDigestReportSource(snapshot);
    const privacy = await this.privacyForDigest(snapshot);
    await privacy.assertCurrent();
    const artifacts = [...(record?.artifacts ?? [])];
    if (artifact && !artifacts.some((entry) => entry.path === artifact.path)) artifacts.push(artifact);
    const priorGel = this.digestGelImages.get(key);
    let gel = priorGel && this.app.vault.getAbstractFileByPath(priorGel.path) instanceof TFile
      ? priorGel : artifact?.kind === "image" ? artifact : undefined;
    let rollbackImage: (() => Promise<void>) | undefined;
    if (!gel) {
      const { rollback, ...image } = await this.writeDigestGelImage(snapshot, preparedGel);
      rollbackImage = rollback;
      gel = image;
      this.digestGelImages.set(key, gel);
    }
    try {
      const reportFolder = configuredReportFolder(this.app);
      await ensureGeneratedOutputFolder(this.app, reportFolder);
      // All asynchronous preparation (including earlier queued reports) is done.
      // Identity and privacy come from the same fresh read immediately before writing.
      const sourceMetadata = await this.readDigestReportSource(snapshot);
      const createdAt = record?.createdAt ?? new Date().toISOString();
      const note = privacy.text(buildDigestExportReportNote({
        sourceName: privacy.label(snapshot.sourceName),
        sourceNotePath: snapshot.sourceRevision.path,
        sourceRevision: snapshot.sourceRevision,
        sourceTopology: snapshot.sourceTopology,
        sourceLength: snapshot.sourceLength,
        enzymeNames: enzymes.map((enzyme) => enzyme.name),
        enzymes: enzymes.map((enzyme) => ({
          name: enzyme.name,
          recognition: enzyme.recognition,
          siteCount: enzyme.siteCount,
        })),
        methylationContext: snapshot.methylationContext,
        hostMethylation: digest.hostMethylation,
        methylationMode: digest.methylationMode,
        methylationLabel: digest.methylationLabel,
        fragments: digest.fragments,
        warnings: digest.warnings,
        uncertainEnzymes: digest.uncertainEnzymes,
        gelImagePath: gel.path,
        sessionArtifacts: [gel, ...artifacts.filter((entry) => entry.path !== gel.path)],
        isPrivate: privacy.isPrivate || sourceMetadata.isPrivate,
        createdAt,
      }), ">");
      await privacy.assertCurrent();
      if (record) {
        const existing = this.app.vault.getAbstractFileByPath(record.path);
        if (existing instanceof TFile) {
          let replaced = false;
          let changed = false;
          const isNewArtifact = artifact != null && !record.artifacts.some((entry) => entry.path === artifact.path);
          const transform = (content: string) => {
            if (content !== record.source) {
              // The scientist edited the report: never overwrite their text.
              if (!isNewArtifact || !artifact) return content;
              const checksum = artifact.sha256 ? ` · SHA-256 \`${artifact.sha256.slice(0, 16)}…\`` : "";
              const next = `${content.trimEnd()}\n\n### Additional digest export\n\n- [[${artifact.path}|${artifact.label}]]${checksum}\n`;
              changed = next !== content;
              return next;
            }
            replaced = true;
            changed = note !== content;
            return note;
          };
          await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [snapshot.sourceRevision.path] },
            { path: record.path, content: note }, { overwrite: { file: existing, transform } });
          record.source = replaced ? note : null;
          record.artifacts = artifacts;
          // A recreated gel can have the same path and checksum, leaving report bytes unchanged.
          return { path: record.path, isPrivate: privacy.isPrivate || sourceMetadata.isPrivate, created: false, changed: changed || gel !== priorGel || artifact != null };
        }
      }
      const reportPath = findUnusedVaultPath(this.app, `${reportFolder}/${this.digestFileStem(snapshot, "digest", privacy)}.report.md`);
      const owner = { path: reportPath, content: note };
      await writeWithPrivateOwnership(this.app, { privacy, file: owner }, owner);
      this.digestReports.set(key, { path: reportPath, source: note, artifacts, createdAt });
      return { path: reportPath, isPrivate: privacy.isPrivate || sourceMetadata.isPrivate, created: true, changed: true };
    } catch (error) {
      // Only compensate an image this action created. Existing report images
      // remain valid evidence for their earlier successful save.
      if (rollbackImage) {
        if (this.digestGelImages.get(key) === gel) this.digestGelImages.delete(key);
        await rollbackImage();
      }
      throw error;
    }
  }
}

/** Raised before a write when the digest's captured source is no longer current. */
class DigestSourceNotCurrentError extends Error {
  constructor(readonly assessment: ReturnType<typeof assessResultSourceRevision>) {
    super(assessment.description);
    this.name = "DigestSourceNotCurrentError";
  }
}

function formatDigestSignedOffset(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}
