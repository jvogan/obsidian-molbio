import type { App } from "obsidian";
import type { HttpBridge } from "../http-bridge";
import { formatBp } from "../plasmid/format-range";
import { PRIMER_TM_METHOD } from "../plasmid/primer";
import type { Plasmid } from "../plasmid/types";
import { getMolBioPlugin } from "../plugin-id";
import { actionLabel } from "./activity-log";

export type WorkbenchStatusChipTone = "neutral" | "ok" | "warning" | "danger" | "muted";
export type WorkbenchStatusChipPriority = "core" | "path" | "runtime" | "operation" | "fault";

export interface WorkbenchStatusChip {
  id: string;
  label: string;
  value: string;
  title: string;
  tone: WorkbenchStatusChipTone;
  priority: WorkbenchStatusChipPriority;
}

export interface WorkbenchStatusMetrics {
  startBp: number | null;
  endBp: number | null;
  lengthBp: number | null;
  gcPercent: number | null;
}

export interface WorkbenchStatusActivity {
  action: string;
  detail?: string;
  by?: string;
  source?: string;
  metadata?: {
    resultStatus?: string;
    operationId?: string;
    actorClient?: string;
  };
}

export interface WorkbenchStatusRuntime {
  settings?: WorkbenchRuntimeSettings;
  httpBridge?: WorkbenchHttpBridgeRuntime;
  workers?: WorkbenchWorkerRuntime;
}

export interface WorkbenchRuntimeSettings {
  httpBridgeEnabled?: boolean;
  httpBridgePort?: number;
  httpBridgeAllowWrites?: boolean;
  httpBridgeAllowLocalModuleRuns?: boolean;
  httpBridgeAllowNetwork?: boolean;
  useWasmRestriction?: boolean;
  useWasmOrfFinder?: boolean;
  useWorkerLayout?: boolean;
  useCanvasRenderer?: boolean;
  useAutoAnnotateWorker?: boolean;
  useParserWorker?: boolean;
  /** Settings: show the engine, worker and bridge rows in the status details (off: only a fault shows). */
  showStatusDiagnostics?: boolean;
}

export interface WorkbenchHttpBridgeRuntime {
  running: boolean | null;
  lastStartError: string | null;
  lastListeningPort?: number;
  permissions?: HttpBridge["permissions"];
}

export interface WorkbenchWorkerRuntime {
  layout: boolean;
  autoAnnotate: boolean;
  parser: boolean;
}

export interface BuildWorkbenchStatusChipsInput {
  filePath: string | null;
  parseErrors?: readonly string[];
  hasSangerMsa?: boolean;
  plasmid: Plasmid | null;
  metrics: WorkbenchStatusMetrics;
  selectedText: string;
  /** The selected value is a cursor readout rather than a selected range. */
  cursorActive?: boolean;
  /** True when no feature, range or caret is selected (the selection state, not the selected name). */
  nothingSelected?: boolean;
  /** Melting temperature (°C) of the active selection, or null when nothing is selected. */
  tmCelsius?: number | null;
  /** True when Start/End/Length/GC/Tm reflect an active feature/range selection rather than the visible range. */
  selectionActive?: boolean;
  runtime?: WorkbenchStatusRuntime;
  lastActivity?: WorkbenchStatusActivity | null;
}

interface MolBioPluginRuntime {
  settings?: WorkbenchRuntimeSettings;
  httpBridge?: Partial<Pick<HttpBridge, "isRunning" | "lastStartError" | "lastListeningPort" | "permissions">>;
  layoutClient?: WorkerClientRuntime;
  autoAnnotateClient?: WorkerClientRuntime;
  parserClient?: WorkerClientRuntime;
}

/** A worker client: `startFailed` is true while its last start failed and its work runs on the main thread. */
interface WorkerClientRuntime {
  readonly startFailed?: boolean;
}

const workerStarted = (client: WorkerClientRuntime | undefined): boolean => Boolean(client) && client?.startFailed !== true;

export function resolveMolecularWorkbenchRuntime(app: App): WorkbenchStatusRuntime {
  const registry = (app as unknown as { plugins?: { plugins?: Record<string, MolBioPluginRuntime> } })
    .plugins?.plugins;
  const plugin = getMolBioPlugin<MolBioPluginRuntime>(registry);
  if (!plugin) return {};

  return {
    settings: plugin.settings,
    httpBridge: plugin.httpBridge ? {
      running: readBridgeRunning(plugin.httpBridge),
      lastStartError: stringOrNull(plugin.httpBridge.lastStartError),
      lastListeningPort: plugin.httpBridge.lastListeningPort,
      permissions: plugin.httpBridge.permissions,
    } : undefined,
    workers: {
      layout: workerStarted(plugin.layoutClient),
      autoAnnotate: workerStarted(plugin.autoAnnotateClient),
      parser: workerStarted(plugin.parserClient),
    },
  };
}

/** Longest selection, in bases, whose Tm the status bar shows. */
export const MAX_STATUS_TM_BASES = 60;

export function buildMolecularWorkbenchStatusChips(input: BuildWorkbenchStatusChipsInput): WorkbenchStatusChip[] {
  const plasmid = input.plasmid;
  const metrics = input.metrics;
  const selectionActive = input.selectionActive === true;
  const parseErrorCount = input.parseErrors?.length ?? 0;
  const sourceValue = parseErrorCount > 0
    ? "parse error"
    : plasmid
      // A linear insert or fragment is a sequence, not a plasmid.
      ? plasmid.topology === "linear" ? "sequence" : "plasmid"
      : input.hasSangerMsa
        ? "Sanger/MSA"
        : input.filePath
          ? "note"
          : "none";
  const sourceTone: WorkbenchStatusChipTone = parseErrorCount > 0
    ? "danger"
    : input.filePath
      ? "ok"
      : "muted";

  // A nearest-neighbour Tm means something for a primer-scale selection only.
  const tmTooLong = metrics.lengthBp != null && metrics.lengthBp > MAX_STATUS_TM_BASES;
  const tm = tmTooLong ? null : input.tmCelsius;

  // GC names whose it is and how long: a range's own, else the whole sequence's (a caret leaves no selection).
  const gcOf = selectionActive
    ? "the selection"
    : plasmid && metrics.lengthBp === plasmid.length ? plasmid.name : "the visible range";
  const gcTitle = `GC of ${gcOf}${metrics.lengthBp == null ? "" : `, ${formatBp(metrics.lengthBp)} bp`}`;

  // An empty selection reads as a sentence, not as the field "Selected" with the value "none".
  const nothingSelected = input.nothingSelected ?? (!input.cursorActive && !input.selectedText);
  const chips: WorkbenchStatusChip[] = [
    // First in the markup as on screen, so a screen reader meets the selection before the other fields.
    chip(
      "selected",
      nothingSelected ? "" : input.cursorActive ? "Caret" : "Selected",
      nothingSelected ? "Nothing selected" : input.selectedText,
      input.cursorActive ? `Caret ${input.selectedText}` : nothingSelected ? "Nothing selected" : `Current workbench selection: ${input.selectedText}`,
      nothingSelected ? "muted" : "ok",
      "core",
    ),
    chip(
      "source",
      "Source",
      sourceValue,
      parseErrorCount > 0
        ? `${parseErrorCount} parse ${parseErrorCount === 1 ? "error" : "errors"} in the active source note.`
        : input.filePath
          ? `Active source note: ${input.filePath}`
          : "No active source note.",
      sourceTone,
      "core",
    ),
    // Start, End and Length describe a selection, so with nothing selected they
    // are left out: omitting them avoids a row of empty dashes. The Selected field keeps
    // the empty state ("none"), and the Sequence field gives the whole length.
    ...(selectionActive ? [
      chip("start", "Start", formatNullableBp(metrics.startBp), "Start coordinate of the active selection.", "neutral", "core"),
      chip("end", "End", formatNullableBp(metrics.endBp), "End coordinate of the active selection.", "neutral", "core"),
      chip(
        "length",
        "Length",
        metrics.lengthBp == null ? "-" : `${formatBp(metrics.lengthBp)} bp`,
        "Length of the active selection.",
        "neutral",
        "core",
      ),
    ] : []),
    chip(
      "gc",
      "GC",
      metrics.gcPercent == null ? "-" : `${metrics.gcPercent.toFixed(1)}%`,
      gcTitle,
      metrics.gcPercent == null ? "muted" : "neutral",
      "core",
    ),
    // Tm is shown only when there is one to show, a primer-scale selection; no "Tm —" for a CDS.
    ...(selectionActive && tm != null && Number.isFinite(tm) ? [chip(
      "tm",
      "Tm",
      formatTm(tm),
      `Estimated melting temperature of the active selection (${PRIMER_TM_METHOD.replace(/\.$/, "")}).`,
      "neutral",
      "core",
    )] : []),
    chip(
      "topology",
      "Topology",
      plasmid?.topology ?? "-",
      plasmid ? `Topology from plasmid block: ${plasmid.topology}` : "No plasmid topology is available.",
      plasmid ? "neutral" : "muted",
      "core",
    ),
    chip(
      "sequence",
      "Sequence",
      sequenceStatusValue(plasmid, input.hasSangerMsa === true),
      sequenceStatusTitle(plasmid, input.hasSangerMsa === true),
      plasmid?.sequence || input.hasSangerMsa ? "ok" : plasmid ? "warning" : "muted",
      "core",
    ),
  ];

  chips.push(lastOperationChip(input.lastActivity ?? null));
  chips.push(chip(
    "path",
    "Path",
    input.filePath ?? "No source note",
    input.filePath ? `Vault path: ${input.filePath}` : "No active source note.",
    input.filePath ? "neutral" : "muted",
    "path",
  ));
  // The engine, worker and bridge rows are for troubleshooting, so a setting turns them on; with it
  // off, only a real fault shows, in plain words.
  const http = httpBridgeChip(input.runtime);
  const faults = faultChips(input.runtime, http);
  if (input.runtime?.settings?.showStatusDiagnostics === true) {
    // A row that carries a fault is a fault row, so a narrow pane, which hides the engine rows, still shows it.
    const faultIds = new Set(faults.map((fault) => fault.id));
    for (const row of [
      rendererChip(input.runtime?.settings),
      wasmChip(input.runtime?.settings),
      workerChip(input.runtime),
      http,
      mcpChip(input.runtime),
    ]) chips.push(faultIds.has(row.id) ? { ...row, priority: "fault" } : row);
  } else {
    chips.push(...faults);
  }
  return chips;
}

/** Keep unexpected access and startup failures visible even with diagnostics off. */
function faultChips(runtime: WorkbenchStatusRuntime | undefined, http: WorkbenchStatusChip): WorkbenchStatusChip[] {
  const settings = runtime?.settings;
  const bridge = runtime?.httpBridge;
  const faults: WorkbenchStatusChip[] = [];
  if (http.priority === "fault") {
    faults.push({ ...http, label: "Local bridge" });
  } else if (settings?.httpBridgeEnabled === true && bridge?.running !== true) {
    if (bridge?.lastStartError) {
      faults.push(chip("http-bridge", "Local bridge", "could not start", `The local bridge could not start: ${bridge.lastStartError}`, "danger", "fault"));
    } else if (bridge?.running === false) {
      faults.push(chip("http-bridge", "Local bridge", "not running", "The local bridge is turned on in settings but is not running.", "warning", "fault"));
    }
  }
  const wanted = [
    ["useWorkerLayout", runtime?.workers?.layout],
    ["useAutoAnnotateWorker", runtime?.workers?.autoAnnotate],
    ["useParserWorker", runtime?.workers?.parser],
  ] as const;
  if (runtime?.workers && wanted.some(([flag, present]) => settings?.[flag] === true && present !== true)) {
    faults.push(chip("worker", "Background work", "could not start", "A background worker could not start, so that work runs in the main window and may feel slower.", "warning", "fault"));
  }
  return faults;
}

function rendererChip(settings: WorkbenchRuntimeSettings | undefined): WorkbenchStatusChip {
  if (!hasSetting(settings, "useCanvasRenderer")) {
    return chip("renderer", "Renderer", "DOM fallback", "Renderer settings are unavailable; using the local DOM fallback.", "muted", "runtime");
  }
  const canvasFlag = settings.useCanvasRenderer === true;
  return chip(
    "renderer",
    "Renderer",
    canvasFlag ? "DOM + canvas flag" : "DOM",
    canvasFlag
      ? "The canvas renderer setting is on; some workbench panels still use the standard renderer where needed."
      : "Canvas renderer flag is off; using the local DOM renderer.",
    canvasFlag ? "ok" : "neutral",
    "runtime",
  );
}

function wasmChip(settings: WorkbenchRuntimeSettings | undefined): WorkbenchStatusChip {
  const exposesRestriction = hasSetting(settings, "useWasmRestriction");
  const exposesOrf = hasSetting(settings, "useWasmOrfFinder");
  if (!exposesRestriction && !exposesOrf) {
    return chip("wasm", "WASM", "TS fallback", "Accelerated calculation settings are unavailable; the standard built-in calculations remain active.", "muted", "runtime");
  }
  const active = [
    settings?.useWasmRestriction === true ? "restriction" : null,
    settings?.useWasmOrfFinder === true ? "ORF" : null,
  ].filter((value): value is string => value !== null);
  return chip(
    "wasm",
    "WASM",
    active.length > 0 ? active.join("+") : "off",
    `WASM flags: restriction ${settings?.useWasmRestriction === true ? "on" : "off"}, ORF ${settings?.useWasmOrfFinder === true ? "on" : "off"}.`,
    active.length > 0 ? "ok" : "neutral",
    "runtime",
  );
}

function workerChip(runtime: WorkbenchStatusRuntime | undefined): WorkbenchStatusChip {
  const settings = runtime?.settings;
  const exposed = [
    hasSetting(settings, "useWorkerLayout") ? ["layout", settings?.useWorkerLayout === true, runtime?.workers?.layout === true] : null,
    hasSetting(settings, "useAutoAnnotateWorker") ? ["annotate", settings?.useAutoAnnotateWorker === true, runtime?.workers?.autoAnnotate === true] : null,
    hasSetting(settings, "useParserWorker") ? ["parser", settings?.useParserWorker === true, runtime?.workers?.parser === true] : null,
  ].filter((item): item is [string, boolean, boolean] => item !== null);
  if (exposed.length === 0) {
    return chip("worker", "Worker", "sync fallback", "Worker settings are unavailable; synchronous fallbacks remain available.", "muted", "runtime");
  }
  const enabled = exposed.filter(([, flag]) => flag).length;
  const ready = exposed.filter(([, flag, present]) => flag && present).length;
  return chip(
    "worker",
    "Worker",
    `${enabled}/${exposed.length} on`,
    `${ready}/${enabled || exposed.length} configured worker clients are present. Flags: ${exposed.map(([name, flag]) => `${name} ${flag ? "on" : "off"}`).join(", ")}.`,
    enabled > 0 ? "ok" : "neutral",
    "runtime",
  );
}

function httpBridgeChip(runtime: WorkbenchStatusRuntime | undefined): WorkbenchStatusChip {
  const settings = runtime?.settings;
  const bridge = runtime?.httpBridge;
  const configuredPort = Number.isFinite(settings?.httpBridgePort) ? settings?.httpBridgePort : 7474;
  // A listener can outlive a settings change while a save or stop is pending.
  if (bridge?.running === true) {
    const port = bridge.lastListeningPort ?? configuredPort;
    const live = bridge.permissions;
    const writes = live?.allowWrites ?? settings?.httpBridgeAllowWrites;
    const programs = live?.allowLocalModuleRuns ?? settings?.httpBridgeAllowLocalModuleRuns;
    const network = live?.allowNetwork ?? settings?.httpBridgeAllowNetwork;
    const switchedOff = settings?.httpBridgeEnabled === false;
    const unexpected = switchedOff || (writes && settings?.httpBridgeAllowWrites === false)
      || (programs && settings?.httpBridgeAllowLocalModuleRuns === false)
      || (network && settings?.httpBridgeAllowNetwork === false);
    const access = [writes ? "read/write" : "read", programs && "programs", network && "network"].filter(Boolean).join(" + ");
    const state = (flag?: boolean) => flag === undefined ? "unknown" : flag ? "on" : "off";
    const title = [
      `Authenticated agents can read notes through the bridge on 127.0.0.1:${port}.`,
      switchedOff ? "The bridge is still running with its switch off." : unexpected ? "Active access exceeds the settings." : "",
      live ? "" : "Only configured permissions are available.",
      `Note writes ${state(writes)}. Local module runs ${state(programs)}. Bridge network requests ${state(network)}.`,
      programs ? "Approved programs can access files and networks with your account’s permissions independently of the bridge switches." : "",
    ].filter(Boolean).join(" ");
    return chip("http-bridge", "HTTP", `${switchedOff ? "still on · " : ""}${access} :${port}`, title,
      unexpected ? "danger" : writes || programs || network || !live ? "warning" : "ok", unexpected ? "fault" : "runtime");
  }
  if (!hasSetting(settings, "httpBridgeEnabled")) {
    return chip("http-bridge", "HTTP", "unknown", "Bridge settings are unavailable.", "muted", "runtime");
  }
  if (settings.httpBridgeEnabled !== true) {
    return chip("http-bridge", "HTTP", "off", `HTTP bridge is disabled on configured port ${configuredPort}.`, "neutral", "runtime");
  }
  if (bridge?.lastStartError) {
    return chip("http-bridge", "HTTP", "error", `HTTP bridge is enabled but last start failed: ${bridge.lastStartError}`, "danger", "runtime");
  }
  if (bridge?.running === false) {
    return chip("http-bridge", "HTTP", `stopped :${configuredPort}`, `HTTP bridge is enabled in settings but is not running on port ${configuredPort}.`, "warning", "runtime");
  }
  return chip("http-bridge", "HTTP", `enabled :${configuredPort}`, `HTTP bridge is enabled in settings on port ${configuredPort}. Running state is unavailable.`, "warning", "runtime");
}

function mcpChip(runtime: WorkbenchStatusRuntime | undefined): WorkbenchStatusChip {
  const settings = runtime?.settings;
  if (runtime?.httpBridge?.running === true) {
    return chip("mcp-bridge", "MCP", "via HTTP", "The separate MCP server can use the running HTTP bridge.", settings?.httpBridgeEnabled === false ? "warning" : "ok", "runtime");
  }
  if (!hasSetting(settings, "httpBridgeEnabled")) {
    return chip("mcp-bridge", "MCP", "external", "MCP server is external; bridge settings are unavailable in this view.", "muted", "runtime");
  }
  if (settings?.httpBridgeEnabled !== true) {
    return chip("mcp-bridge", "MCP", "off", "MCP server proxies the HTTP bridge; HTTP bridge is disabled.", "neutral", "runtime");
  }
  return chip("mcp-bridge", "MCP", "waiting", "MCP server is external; HTTP bridge is enabled but not confirmed running.", "warning", "runtime");
}

function lastOperationChip(activity: WorkbenchStatusActivity | null): WorkbenchStatusChip {
  if (!activity) {
    return chip("last-operation", "Last action", "none", "No local activity has been recorded for this source note.", "muted", "operation");
  }
  const status = normalizeResultStatus(activity.metadata?.resultStatus);
  const value = formatLastOperation(activity.action, status);
  const actor = activity.by ? `Source: ${activity.by}.` : "Source unavailable.";
  const operation = activity.metadata?.operationId ? ` Operation: ${activity.metadata.operationId}.` : "";
  const detail = activity.detail ? ` Detail: ${activity.detail}` : "";
  return chip(
    "last-operation",
    "",
    value,
    `${value} · ${actor}${operation}${detail}`,
    status?.tone ?? "neutral",
    "operation",
  );
}

const workbenchPastAction: Readonly<Record<string, string>> = {
  "sequence-edit": "Edited sequence",
  assembly: "Assembled construct",
  ligation: "Ligated fragments",
  "pcr-product": "Created PCR product",
  "primer-design": "Designed primers",
  "operation-report-create": "Created report",
  digest: "Ran digest",
  verify: "Ran verification",
};

function formatLastOperation(action: string, status: ReturnType<typeof normalizeResultStatus>): string {
  const slug = action.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/\.$/, "");
  if (status?.tone === "danger") return slug === "operation-report-create" ? "Could not create report" : `${humanizeAction(action)} failed`;
  if (status?.tone === "neutral") return `${humanizeAction(action)} · ${status.label}`;
  const label = actionLabel(slug);
  const value = Object.hasOwn(workbenchPastAction, slug) ? workbenchPastAction[slug]
    : typeof label === "string" && label !== slug ? label
    : status?.tone === "ok" ? `${humanizeAction(action)} completed` : humanizeAction(action);
  if (status?.tone === "warning") return `${value}${status.label === "note" ? " with a note" : " with warnings"}`;
  return value;
}

function sequenceStatusValue(plasmid: Plasmid | null, hasSangerMsa: boolean): string {
  if (plasmid?.sequence) return `${formatBp(plasmid.sequence.length)} bp`;
  if (plasmid) return "length-only";
  if (hasSangerMsa) return "trace/MSA";
  return "-";
}

function sequenceStatusTitle(plasmid: Plasmid | null, hasSangerMsa: boolean): string {
  if (plasmid?.sequence) return `Stored sequence is ${formatBp(plasmid.sequence.length)} bp.`;
  if (plasmid) return "The plasmid has length and annotations but no stored sequence.";
  if (hasSangerMsa) return "This note is available to the workbench as a trace or alignment.";
  return "No sequence state is available.";
}

/** "1 more detail", "3 more details": the status button's count says what it counts. */
export function workbenchMoreDetailsLabel(count: number): string {
  return `${count.toLocaleString()} more ${count === 1 ? "detail" : "details"}`;
}

function chip(
  id: string,
  label: string,
  value: string,
  title: string,
  tone: WorkbenchStatusChipTone,
  priority: WorkbenchStatusChipPriority,
): WorkbenchStatusChip {
  return { id, label, value, title, tone, priority };
}

function hasSetting<T extends keyof WorkbenchRuntimeSettings>(
  settings: WorkbenchRuntimeSettings | undefined,
  key: T,
): settings is WorkbenchRuntimeSettings & Required<Pick<WorkbenchRuntimeSettings, T>> {
  return Boolean(settings && Object.prototype.hasOwnProperty.call(settings, key));
}

function readBridgeRunning(bridge: { isRunning?: () => boolean }): boolean | null {
  if (typeof bridge.isRunning !== "function") return null;
  try {
    return bridge.isRunning();
  } catch {
    return null;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeResultStatus(status: string | undefined): { label: string; tone: WorkbenchStatusChipTone } | null {
  if (!status) return null;
  const normalized = status.trim().toLowerCase();
  if (!normalized) return null;
  if (["succeeded", "success", "ok", "saved", "complete", "completed"].includes(normalized)) {
    return { label: "ok", tone: "ok" };
  }
  if (["warning", "warn", "partial", "note"].includes(normalized)) {
    return { label: normalized === "note" ? "note" : "warn", tone: "warning" };
  }
  if (["failed", "failure", "error"].includes(normalized)) {
    return { label: "failed", tone: "danger" };
  }
  return { label: normalized, tone: "neutral" };
}

function humanizeAction(action: string): string {
  const cleaned = action.trim().replace(/[_-]+/g, " ");
  if (!cleaned) return "operation";
  return cleaned.replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatNullableBp(value: number | null): string {
  return value == null ? "-" : formatBp(value);
}

function formatTm(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? `${value.toFixed(1)} °C` : "—";
}

const CORE_STATUS_OVERFLOW_IDS = ["tm", "gc", "length", "end", "start"] as const;

/**
 * Keep the status bar on one row. While the track overflows, fields move in
 * lowest-priority-first order (secondary facts with path first, then Tm, GC,
 * Length, End, Start) to the front of the overflow list in their own bar order;
 * the selection always stays. `label(n)` updates the More button text for `n`
 * moved fields so width changes from the button label are respected.
 */
export function fitWorkbenchStatusTrack(track: HTMLElement, overflow: HTMLElement, label?: (moved: number) => void): string[] {
  const order = Array.from(track.children);
  label?.(0);
  if (order.length === 0) return [];

  const initialScrollWidth = track.scrollWidth;
  const initialClientWidth = track.clientWidth;
  if (initialScrollWidth <= initialClientWidth) return [];

  // Secondary facts (Last action, Tracks, Path, faults) sit inline after the
  // core fields while they fit and give way first, with Path ahead of others.
  const isPath = (chip: Element): boolean => (chip as HTMLElement).dataset.statusPriority === "path";
  const giveWay = order.slice().reverse().filter((chip) => {
    const priority = (chip as HTMLElement).dataset.statusPriority;
    return Boolean(priority) && priority !== "core";
  }).sort((a, b) => Number(isPath(b)) - Number(isPath(a)));

  const candidateSet = new Set<Element>(giveWay);
  const candidates: Element[] = [...giveWay];
  const byStatusId = new Map<string, Element>();
  for (const chip of order) {
    const id = (chip as HTMLElement).dataset.statusId;
    if (id && !byStatusId.has(id)) byStatusId.set(id, chip);
  }
  for (const id of CORE_STATUS_OVERFLOW_IDS) {
    const chip = byStatusId.get(id);
    if (chip && !candidateSet.has(chip)) {
      candidateSet.add(chip);
      candidates.push(chip);
    }
  }
  if (candidates.length === 0) return [];

  // Read every chip's geometry in a single pass before mutating the DOM so
  // overflowing bars avoid per-chip forced reflows.
  const rects = order.map((chip) => chip.getBoundingClientRect());
  const chipWidthMap = new Map<Element, number>();
  let measuredSum = 0;
  let allMeasured = true;
  for (let i = 0; i < order.length; i++) {
    const chip = order[i];
    const rectWidth = rects[i].width;
    const width = rectWidth > 0 ? rectWidth : (chip as HTMLElement).offsetWidth;
    if (!(width > 0)) {
      allMeasured = false;
      break;
    }
    chipWidthMap.set(chip, width);
    measuredSum += width;
  }

  const moved: Element[] = [];
  if (allMeasured) {
    const gap = order.length > 1
      ? (rects[0].width > 0 && rects[1].width > 0 && Number.isFinite(rects[1].left) && Number.isFinite(rects[0].right)
        ? Math.max(0, rects[1].left - rects[0].right)
        : Math.max(0, (initialScrollWidth - measuredSum) / (order.length - 1)))
      : 0;
    let remainingWidth = initialScrollWidth;
    let remainingCount = order.length;
    let availableWidth = initialClientWidth;

    // Overflow at 0 moved guarantees at least the first candidate moves.
    const first = candidates[0];
    moved.push(first);
    remainingWidth -= (chipWidthMap.get(first) ?? 0) + (remainingCount > 1 ? gap : 0);
    remainingCount -= 1;

    // Account for the More button's 0 -> 1+ width delta with a single re-read.
    if (label) {
      label(1);
      availableWidth = track.clientWidth;
    }

    let nextIndex = 1;
    while (nextIndex < candidates.length && remainingWidth > availableWidth + 0.5) {
      const chip = candidates[nextIndex++];
      moved.push(chip);
      remainingWidth -= (chipWidthMap.get(chip) ?? 0) + (remainingCount > 1 ? gap : 0);
      remainingCount -= 1;
    }

    // Batch DOM removals into a single write pass, then verify once against
    // real layout in case subpixel rounding or multi-digit More text overflowed.
    for (const chip of moved) chip.remove();
    if (!label || moved.length !== 1) label?.(moved.length);
    for (; nextIndex < candidates.length; nextIndex++) {
      if (track.scrollWidth <= track.clientWidth) break;
      const chip = candidates[nextIndex];
      moved.push(chip);
      chip.remove();
      label?.(moved.length);
    }
  } else {
    for (const chip of candidates) {
      if (track.scrollWidth <= track.clientWidth) break;
      moved.push(chip);
      chip.remove();
      label?.(moved.length);
    }
  }

  moved.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  overflow.prepend(...moved);
  return moved.map((chip) => chip.firstChild?.textContent ?? "");
}

/**
 * Update an already-mounted status chip element in place when only metric values,
 * tone, or tooltip descriptions changed. Avoids tearing down the status track.
 */
export function patchWorkbenchStatusChipElement(el: HTMLElement, chip: WorkbenchStatusChip): void {
  if (el.dataset.statusTone !== chip.tone) el.dataset.statusTone = chip.tone;
  if (el.dataset.statusPriority !== chip.priority) el.dataset.statusPriority = chip.priority;
  if (chip.id === "linear-tracks" || chip.priority === "fault") {
    if (el.getAttribute("aria-label") !== chip.title) el.setAttribute("aria-label", chip.title);
    if (el.title) el.title = "";
  } else if (chip.id !== "selected" || chip.label) {
    const nextTitle = chip.id === "selected" ? `${chip.label} ${chip.value}` : chip.title;
    if (el.title !== nextTitle) el.title = nextTitle;
    if (el.hasAttribute("aria-label")) el.removeAttribute("aria-label");
  } else {
    if (el.title) el.title = "";
    if (el.hasAttribute("aria-label")) el.removeAttribute("aria-label");
  }
  const labelEl = el.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-status-chip-label");
  if (labelEl && labelEl.textContent !== chip.label) labelEl.textContent = chip.label;
  const valueEl = el.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-status-chip-value");
  if (valueEl && valueEl.textContent !== chip.value) setWorkbenchStatusChipValue(valueEl, chip);
}

/**
 * Writes a chip's value. A note path keeps its folders and its name in separate
 * spans, so a long path gives way in the middle: the folders shorten first, the
 * note's name last.
 */
export function setWorkbenchStatusChipValue(valueEl: HTMLElement, chip: WorkbenchStatusChip): void {
  const nameAt = chip.id === "path" ? chip.value.lastIndexOf("/") + 1 : 0;
  if (nameAt > 0 && nameAt < chip.value.length) {
    const doc = valueEl.ownerDocument;
    const folder = doc.createElement("span");
    folder.className = "molbio-molecular-workbench-status-path-folder";
    folder.textContent = chip.value.slice(0, nameAt);
    const name = doc.createElement("span");
    name.className = "molbio-molecular-workbench-status-path-name";
    name.textContent = chip.value.slice(nameAt);
    valueEl.replaceChildren(folder, name);
  } else {
    valueEl.textContent = chip.value;
  }
}
