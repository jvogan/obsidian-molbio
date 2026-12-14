/**
 * cloning-canvas.ts - Pure JSON Canvas builders for cloning workflows.
 *
 * This module intentionally has no Obsidian dependency. UI commands, HTTP
 * endpoints, or MCP tools can provide resolved vault paths and receive a
 * reusable JSON Canvas model plus a compact workflow summary.
 */

import { buildIncubationLines, buildInactivationLines, cardHeightFor } from "../notebook-canvas-strategy";

export type JsonCanvasSide = "left" | "right" | "top" | "bottom";

export interface JsonCanvasFileNode {
  id: string;
  type: "file";
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface JsonCanvasTextNode {
  id: string;
  type: "text";
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface JsonCanvasLinkNode {
  id: string;
  type: "link";
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type JsonCanvasNode = JsonCanvasFileNode | JsonCanvasTextNode | JsonCanvasLinkNode;

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide: JsonCanvasSide;
  toSide: JsonCanvasSide;
  label?: string;
}

export interface JsonCanvasData {
  nodes: JsonCanvasNode[];
  edges: JsonCanvasEdge[];
}

export interface CanvasFileRef {
  /** Vault-relative file path, e.g. "Plasmids/pUC19.md". */
  path: string;
  /** Optional display name. Falls back to the path basename without ".md". */
  name?: string;
}

export type CloningWorkflowType = "digest" | "subclone" | "overview";

export interface BuildCloningCanvasInput {
  workflow?: CloningWorkflowType;
  source: CanvasFileRef;
  destination?: CanvasFileRef | null;
  /** Restriction enzyme names. A comma-delimited string is accepted for bridge/UI convenience. */
  enzymes?: readonly string[] | string;
  /** Additional file refs for overview canvases. Source and destination are included automatically. */
  overviewPlasmids?: readonly CanvasFileRef[];
}

export interface CloningWorkflowSummary {
  workflow: CloningWorkflowType;
  title: string;
  description: string;
  sourceName: string;
  destinationName?: string;
  enzymeNames: string[];
  steps: string[];
  fileNodeCount: number;
  textNodeCount: number;
  edgeCount: number;
}

export interface CloningCanvasBuildResult {
  canvas: JsonCanvasData;
  summary: CloningWorkflowSummary;
}

const FILE_W = 400;
const FILE_H = 600;
const NODE_GAP = 80;
const TEXT_H = 140;
const FILE_CENTER_Y = FILE_H / 2;
const TEXT_Y = FILE_CENTER_Y - TEXT_H / 2;

/**
 * Build a cloning workflow JSON Canvas model with deterministic node ids and
 * coordinates. The caller remains responsible for creating or opening the
 * `.canvas` file.
 */
export function buildCloningCanvas(input: BuildCloningCanvasInput): CloningCanvasBuildResult {
  const workflow = input.workflow ?? "digest";
  const enzymeNames = parseEnzymes(input.enzymes);
  let canvas: JsonCanvasData;

  if (workflow === "digest") {
    canvas = buildDigestCanvas(input.source, enzymeNames);
  } else if (workflow === "subclone") {
    canvas = buildSubcloneCanvas(input.source, input.destination ?? null, enzymeNames);
  } else {
    canvas = buildOverviewCanvas(input);
  }

  return {
    canvas,
    summary: summarizeCloningWorkflow(workflow, input, enzymeNames, canvas),
  };
}

/** Convenience wrapper for callers that only need the JSON Canvas payload. */
export function buildCloningCanvasData(input: BuildCloningCanvasInput): JsonCanvasData {
  return buildCloningCanvas(input).canvas;
}

export function summarizeCloningWorkflow(
  workflow: CloningWorkflowType,
  input: BuildCloningCanvasInput,
  enzymeNames: readonly string[],
  canvas: JsonCanvasData,
): CloningWorkflowSummary {
  const sourceName = fileRefName(input.source);
  const destinationName = input.destination ? fileRefName(input.destination) : undefined;
  const fileNodeCount = canvas.nodes.filter((node) => node.type === "file").length;
  const textNodeCount = canvas.nodes.length - fileNodeCount;

  if (workflow === "digest") {
    return {
      workflow,
      title: "Restriction digest",
      description: `Digest ${sourceName} and review expected fragments.`,
      sourceName,
      destinationName,
      enzymeNames: [...enzymeNames],
      steps: [
        "Open the source plasmid.",
        "Digest with selected restriction enzymes.",
        "Review expected fragments and confirm on gel.",
      ],
      fileNodeCount,
      textNodeCount,
      edgeCount: canvas.edges.length,
    };
  }

  if (workflow === "subclone") {
    return {
      workflow,
      title: "Subclone insert",
      description: destinationName
        ? `Move an insert from ${sourceName} into ${destinationName}.`
        : `Plan insert isolation from ${sourceName} and capture the destination vector later.`,
      sourceName,
      destinationName,
      enzymeNames: [...enzymeNames],
      steps: [
        "Digest the source plasmid.",
        "Gel-purify the insert fragment.",
        "Ligate into the destination vector.",
        "Transform and screen colonies.",
        "Verify the recombinant construct.",
      ],
      fileNodeCount,
      textNodeCount,
      edgeCount: canvas.edges.length,
    };
  }

  const plasmidCount = canvas.nodes.filter((node) => node.type === "file").length;
  return {
    workflow,
    title: "Plasmid overview",
    description: `Lay out ${plasmidCount} plasmid file${plasmidCount === 1 ? "" : "s"} for comparison.`,
    sourceName,
    destinationName,
    enzymeNames: [...enzymeNames],
    steps: ["Compare selected plasmids side by side."],
    fileNodeCount,
    textNodeCount,
    edgeCount: canvas.edges.length,
  };
}

function buildDigestCanvas(source: CanvasFileRef, enzymes: readonly string[]): JsonCanvasData {
  const enzymeText = enzymeListText(enzymes);
  const sourceName = fileRefName(source);
  // Each enzyme's own NEB conditions (see notebook-canvas-strategy.ts). The
  // card grows downward for the extra rows; nothing sits below it.
  const incubation = buildIncubationLines(enzymes);
  const inactivation = buildInactivationLines(enzymes);
  const digestText = `**Restriction digest**\n\nEnzymes: ${enzymeText}\n\n${[...incubation, ...inactivation].map((line) => `- ${line}`).join("\n")}`;
  const nodes: JsonCanvasNode[] = [
    fileNode("source", source.path, 0, 0, FILE_W, FILE_H),
    // Sized from the rows its text wraps to; a bullet's indent leaves fewer
    // characters a row than the Strategy card has.
    textNode("digest", digestText, 500, 200, 280, cardHeightFor(digestText, 180)),
    textNode(
      "fragments",
      `**Digest fragments**\n\nExpected from ${sourceName}:\n- Fragment 1 (__ bp)\n- Fragment 2 (__ bp)\n\nRun on agarose gel to confirm sizes.`,
      900,
      100,
      280,
      240,
    ),
  ];
  const edges: JsonCanvasEdge[] = [
    edge("e-source-digest", "source", "digest", "digest"),
    edge("e-digest-fragments", "digest", "fragments", "yields"),
  ];
  return { nodes, edges };
}

function buildSubcloneCanvas(
  source: CanvasFileRef,
  destination: CanvasFileRef | null,
  enzymes: readonly string[],
): JsonCanvasData {
  const enzymeText = enzymeListText(enzymes);
  const sourceName = fileRefName(source);
  const destinationName = destination ? fileRefName(destination) : "Vector";
  const nodes: JsonCanvasNode[] = [];
  const edges: JsonCanvasEdge[] = [];

  let x = 0;
  nodes.push(fileNode("source", source.path, x, 0, FILE_W, FILE_H));
  const xAfterSource = x + FILE_W + NODE_GAP;

  nodes.push(textNode(
    "digest",
    `**Restriction digest**\n\nEnzymes: ${enzymeText}\n\n- 37 C, 1 h\n- Heat-inactivate`,
    xAfterSource,
    TEXT_Y,
    260,
    TEXT_H,
  ));
  edges.push(edge("e-source-digest", "source", "digest", "digest"));
  const xAfterDigest = xAfterSource + 260 + NODE_GAP;

  nodes.push(textNode(
    "insert",
    "**Insert fragment**\n\nGel-purify band:\n- __ bp insert\n- Check for correct ends",
    xAfterDigest,
    TEXT_Y,
    240,
    TEXT_H,
  ));
  edges.push(edge("e-digest-insert", "digest", "insert", "isolate"));
  const xAfterInsert = xAfterDigest + 240 + NODE_GAP;

  nodes.push(textNode(
    "ligate",
    "**Ligation**\n\nInsert:Vector ~3:1 molar ratio\nT4 DNA Ligase, 16 C overnight\nor room temp, 10 min (quick)",
    xAfterInsert,
    TEXT_Y,
    260,
    TEXT_H,
  ));
  edges.push(edge("e-insert-ligate", "insert", "ligate", "ligate into"));
  const xAfterLigate = xAfterInsert + 260 + NODE_GAP;

  if (destination) {
    nodes.push(fileNode("destination", destination.path, xAfterLigate, 0, FILE_W, FILE_H));
    edges.push(edge("e-ligate-destination", "ligate", "destination", "into vector"));
    x = xAfterLigate + FILE_W + NODE_GAP;
  } else {
    nodes.push(textNode(
      "destination",
      `**Destination vector**\n\n${destinationName}\n\n- __ bp backbone\n- Linearized with ${enzymeText}`,
      xAfterLigate,
      TEXT_Y,
      260,
      TEXT_H,
    ));
    edges.push(edge("e-ligate-destination", "ligate", "destination", "into vector"));
    x = xAfterLigate + 260 + NODE_GAP;
  }

  nodes.push(textNode(
    "result",
    `**Recombinant construct**\n\n${sourceName} insert in ${destinationName}\n\n- Transform competent cells\n- Screen colonies by PCR\n- Verify by sequencing`,
    x,
    TEXT_Y,
    300,
    180,
  ));
  edges.push(edge("e-destination-result", "destination", "result", "yields"));

  return { nodes, edges };
}

function buildOverviewCanvas(input: BuildCloningCanvasInput): JsonCanvasData {
  const refs = uniqueFileRefs([
    input.source,
    ...(input.destination ? [input.destination] : []),
    ...(input.overviewPlasmids ?? []),
  ]);

  return {
    nodes: refs.map((ref, idx) => fileNode(
      `plasmid-${idx}`,
      ref.path,
      idx * (FILE_W + NODE_GAP),
      0,
      FILE_W,
      FILE_H,
    )),
    edges: [],
  };
}

function fileNode(
  id: string,
  file: string,
  x: number,
  y: number,
  width: number,
  height: number,
): JsonCanvasFileNode {
  return { id, type: "file", file, x, y, width, height };
}

function textNode(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
): JsonCanvasTextNode {
  return { id, type: "text", text, x, y, width, height };
}

function edge(id: string, fromNode: string, toNode: string, label: string): JsonCanvasEdge {
  return {
    id,
    fromNode,
    toNode,
    fromSide: "right",
    toSide: "left",
    label,
  };
}

function parseEnzymes(input: readonly string[] | string | undefined): string[] {
  const raw = typeof input === "string" ? input.split(",") : input ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const name = String(item).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function enzymeListText(enzymes: readonly string[]): string {
  return enzymes.length > 0 ? enzymes.join(", ") : "___";
}

function uniqueFileRefs(refs: readonly CanvasFileRef[]): CanvasFileRef[] {
  const seen = new Set<string>();
  const out: CanvasFileRef[] = [];
  for (const ref of refs) {
    const key = ref.path.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...ref, path: key });
  }
  return out;
}

function fileRefName(ref: CanvasFileRef): string {
  const explicit = ref.name?.trim();
  if (explicit) return explicit;
  const last = ref.path.split("/").filter(Boolean).pop() ?? ref.path;
  return last.replace(/\.md$/i, "");
}
