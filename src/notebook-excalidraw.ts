/**
 * notebook-excalidraw.ts — Pure emit-only Excalidraw scene engine.
 *
 * Turns molbio data shapes (plasmids, notebook graphs, connections views,
 * inventory↔plasmid links) into Excalidraw JSON scenes that can be saved
 * to a vault file or sent to excalidraw.com / the Obsidian-Excalidraw-Plugin.
 *
 * Constraints:
 *  - PURE: no Obsidian, no DOM, no fs, no network, no new deps.
 *  - DETERMINISTIC: identical input → identical output. Sequential
 *    `${prefix}-${index}` ids; constant `seed`/`version`/`versionNonce`.
 *  - PROGRESSIVE: each emitter takes a self-contained input shape.
 *  - LAYOUT-RIGHT-NOT-PERFECT: feature-arc placement is polar-mid-angle
 *    approximation (no per-feature tangent rotation). "Looks right in
 *    Excalidraw" is the bar.
 */

// ── Types ───────────────────────────────────────────────────────────────────

export interface ExScene {
  type: "excalidraw";
  version: 2;
  source: string;
  elements: ExElement[];
  appState: { gridSize: null; viewBackgroundColor: string };
  files: Record<string, never>;
}

export type ExElement = ExRect | ExEllipse | ExText | ExArrow | ExLine;

interface ExBase {
  id: string;
  x: number; y: number; width: number; height: number;
  angle: number;
  strokeColor: string; backgroundColor: string;
  fillStyle: "solid" | "hachure" | "cross-hatch" | "zigzag";
  strokeWidth: number;
  strokeStyle: "solid" | "dashed" | "dotted";
  roughness: 0 | 1 | 2;
  opacity: number;
  seed: number; version: number; versionNonce: number;
  isDeleted: false;
  groupIds: string[];
  frameId: null;
  boundElements: ExBoundElement[] | null;
  link: string | null;
  locked: false;
}

export interface ExBoundElement { id: string; type: "arrow" | "text" }
export interface ExBinding { elementId: string; focus: number; gap: number }
export type ExArrowhead = null | "arrow" | "bar" | "dot" | "triangle";

export interface ExRect extends ExBase {
  type: "rectangle";
  roundness: { type: 1 | 2 | 3 } | null;
}
export interface ExEllipse extends ExBase {
  type: "ellipse";
  roundness: { type: 1 | 2 | 3 } | null;
}
export interface ExText extends ExBase {
  type: "text";
  text: string;
  fontSize: number;
  fontFamily: 1 | 2 | 3;
  textAlign: "left" | "center" | "right";
  verticalAlign: "top" | "middle" | "bottom";
  containerId: string | null;
  originalText: string;
  autoResize: boolean;
  lineHeight: number;
}
export interface ExArrow extends ExBase {
  type: "arrow";
  points: Array<[number, number]>;
  lastCommittedPoint: null;
  startBinding: ExBinding | null;
  endBinding: ExBinding | null;
  startArrowhead: ExArrowhead;
  endArrowhead: ExArrowhead;
  elbowed: boolean;
}
export interface ExLine extends ExBase {
  type: "line";
  points: Array<[number, number]>;
  lastCommittedPoint: null;
  startBinding: null;
  endBinding: null;
  startArrowhead: null;
  endArrowhead: null;
}

// ── Public input shapes ─────────────────────────────────────────────────────

export interface PlasmidInput {
  name: string;
  length: number;
  topology: "circular" | "linear";
  features: ReadonlyArray<{ id?: string; name: string; type: string; start: number; end: number; strand?: 1 | -1 | 0 }>;
  /** Optional vault path/name for the source-link annotation. */
  sourceNotePath?: string;
}
export interface GraphInput {
  title: string;
  nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
  edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
  /** Optional vault path/name for the source-link annotation. */
  sourceNotePath?: string;
  /** Included vault sources, used for export privacy; never serialized. */
  sourceNotePaths?: readonly string[];
}
export interface ConnectionsInput {
  centerNoteName: string;
  lenses: ReadonlyArray<"lineage" | "construction" | "notebook" | "similarity" | "provenance">;
  nodes: ReadonlyArray<{ id: string; label: string; lens: string; isCenter?: boolean }>;
  edges: ReadonlyArray<{ source: string; target: string; lens: string }>;
  /** Optional vault path/name for the source-link annotation. Falls back to centerNoteName. */
  sourceNotePath?: string;
}
export interface InventoryGraphInput {
  items: ReadonlyArray<{ id: string; name: string; kind: string; linkedPlasmids?: ReadonlyArray<string> }>;
  plasmids: ReadonlyArray<{ id: string; name: string }>;
  /** Optional vault path/name for the source-link annotation. */
  sourceNotePath?: string;
}

// ── Constants ───────────────────────────────────────────────────────────────

/**
 * Sensible molbio defaults. Constant `seed` / `version` /
 * `versionNonce` keep scene output byte-stable for tests.
 */
const BASE = {
  angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
  roughness: 1, opacity: 100,
  seed: 1, version: 1, versionNonce: 1,
  isDeleted: false, groupIds: [], frameId: null,
  boundElements: null, link: null, locked: false,
} as const;

const SOURCE_URL = "https://github.com/jvogan/obsidian-molbio";

const FEATURE_PALETTE: Array<{ pattern: RegExp; stroke: string; fill: string }> = [
  { pattern: /promoter/i, stroke: "#1971c2", fill: "#a5d8ff" },
  { pattern: /\b(cds|gene|orf)\b/i, stroke: "#2f9e44", fill: "#b2f2bb" },
  { pattern: /terminator/i, stroke: "#c92a2a", fill: "#ffc9c9" },
  { pattern: /\b(origin|ori|rep_origin)\b/i, stroke: "#e8590c", fill: "#ffd8a8" },
  { pattern: /\b(resistance|marker|selection)\b/i, stroke: "#9c36b5", fill: "#d0bfff" },
];
const DEFAULT_FEAT = { stroke: "#1e1e1e", fill: "#ffffff" };

const LENS_PALETTE: Record<string, { stroke: string; fill: string }> = {
  lineage: { stroke: "#1971c2", fill: "#a5d8ff" },
  construction: { stroke: "#2f9e44", fill: "#b2f2bb" },
  notebook: { stroke: "#495057", fill: "#f1f3f5" },
  similarity: { stroke: "#9c36b5", fill: "#d0bfff" },
  provenance: { stroke: "#e8590c", fill: "#ffd8a8" },
};
const LENS_FALLBACK = { stroke: "#1e1e1e", fill: "#f8f9fa" };
const CENTER_STYLE = { stroke: "#1e1e1e", fill: "#fff3bf" };
const NODE_STYLE = { stroke: "#1e1e1e", fill: "#f1f3f5" };
const EDGE_STROKE = "#495057";

const PLASMID = {
  centerX: 1000, centerY: 1000, radius: 300, backboneStroke: 4,
  featureRadius: 28,
  linearLeftX: 400, linearY: 1000, linearWidth: 1200,
  featureBoxW: 140, featureBoxH: 50,
} as const;

const NODE = { width: 160, height: 60 } as const;

/**
 * Anchor points for the universal source-link (top-right) and annotations
 * (bottom-left) groups. Same coordinates across all four emitters so the
 * polish elements appear in a consistent on-canvas location regardless of
 * the scene type.
 */
const POLISH = {
  sourceLinkX: 1500, sourceLinkY: 60, sourceLinkW: 360,
  annRectX: 80, annRectY: 1500, annRectW: 320, annRectH: 110,
  annPadX: 14, annPadY: 14,
} as const;
const SOURCE_LINK_COLOR = "#999999";
const ANN_STROKE = "#adb5bd";
const ANN_FILL = "#f8f9fa";

// ── Element factories ───────────────────────────────────────────────────────

interface RectOpts {
  id: string; x: number; y: number; width: number; height: number;
  strokeColor?: string; backgroundColor?: string; strokeWidth?: number;
  roundness?: { type: 1 | 2 | 3 } | null;
  groupIds?: string[]; boundElements?: ExBoundElement[] | null;
}
function rect(o: RectOpts): ExRect {
  return {
    ...BASE, type: "rectangle",
    id: o.id, x: o.x, y: o.y, width: o.width, height: o.height,
    strokeColor: o.strokeColor ?? BASE.strokeColor,
    backgroundColor: o.backgroundColor ?? BASE.backgroundColor,
    strokeWidth: o.strokeWidth ?? BASE.strokeWidth,
    roundness: o.roundness ?? null,
    groupIds: [...(o.groupIds ?? [])],
    boundElements: o.boundElements ?? null,
  };
}

interface EllipseOpts extends Omit<RectOpts, "roundness"> {}
function ellipse(o: EllipseOpts): ExEllipse {
  return {
    ...BASE, type: "ellipse",
    id: o.id, x: o.x, y: o.y, width: o.width, height: o.height,
    strokeColor: o.strokeColor ?? BASE.strokeColor,
    backgroundColor: o.backgroundColor ?? BASE.backgroundColor,
    strokeWidth: o.strokeWidth ?? BASE.strokeWidth,
    roundness: null,
    groupIds: [...(o.groupIds ?? [])],
    boundElements: o.boundElements ?? null,
  };
}

interface TextOpts {
  id: string; text: string; x: number; y: number;
  width?: number; height?: number;
  fontSize?: number; fontFamily?: 1 | 2 | 3;
  align?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
  containerId?: string | null;
  strokeColor?: string;
  groupIds?: string[];
}
function text(o: TextOpts): ExText {
  const fontSize = o.fontSize ?? 20;
  const lineHeight = 1.25;
  const t = o.text;
  const width = o.width ?? Math.max(fontSize * 0.6 * Math.max(t.length, 1), 40);
  const height = o.height ?? Math.ceil(fontSize * lineHeight);
  return {
    ...BASE, type: "text",
    id: o.id, x: o.x, y: o.y, width, height,
    text: t, fontSize, fontFamily: o.fontFamily ?? 1,
    textAlign: o.align ?? "center",
    verticalAlign: o.verticalAlign ?? "top",
    containerId: o.containerId ?? null,
    originalText: t, autoResize: true, lineHeight,
    strokeColor: o.strokeColor ?? BASE.strokeColor,
    groupIds: [...(o.groupIds ?? [])],
  };
}

interface ArrowOpts {
  id: string;
  from: { cx: number; cy: number };
  to: { cx: number; cy: number };
  startBinding?: ExBinding | null;
  endBinding?: ExBinding | null;
  strokeColor?: string;
  groupIds?: string[];
}
function arrow(o: ArrowOpts): ExArrow {
  const dx = o.to.cx - o.from.cx;
  const dy = o.to.cy - o.from.cy;
  return {
    ...BASE, type: "arrow",
    id: o.id, x: o.from.cx, y: o.from.cy,
    width: Math.abs(dx) || 1, height: Math.abs(dy) || 1,
    points: [[0, 0], [dx, dy]],
    lastCommittedPoint: null,
    startBinding: o.startBinding ?? null,
    endBinding: o.endBinding ?? null,
    startArrowhead: null, endArrowhead: "arrow",
    elbowed: false,
    strokeColor: o.strokeColor ?? EDGE_STROKE,
    groupIds: [...(o.groupIds ?? [])],
  };
}

interface LineOpts {
  id: string; x: number; y: number; width: number; height: number;
  points: Array<[number, number]>;
  strokeColor?: string; strokeWidth?: number;
  groupIds?: string[];
}
function line(o: LineOpts): ExLine {
  return {
    ...BASE, type: "line",
    id: o.id, x: o.x, y: o.y,
    width: o.width || 1, height: o.height || 1,
    points: o.points,
    lastCommittedPoint: null,
    startBinding: null, endBinding: null,
    startArrowhead: null, endArrowhead: null,
    strokeColor: o.strokeColor ?? BASE.strokeColor,
    strokeWidth: o.strokeWidth ?? BASE.strokeWidth,
    groupIds: [...(o.groupIds ?? [])],
  };
}

// ── Polish: source-link + annotations group ────────────────────────────────

/**
 * Build a top-right source-link text element. Empty/missing path produces
 * no element (returns []). Wiki-link syntax `[[name]]` is rendered as a
 * clickable link by the Obsidian Excalidraw plugin.
 */
function buildSourceLink(sourceNotePath: string | undefined): ExText[] {
  const name = (sourceNotePath ?? "").trim();
  if (!name) return [];
  return [text({
    id: idFor("source-link", 0),
    text: `Source: [[${name}]]`,
    x: POLISH.sourceLinkX, y: POLISH.sourceLinkY, width: POLISH.sourceLinkW,
    fontSize: 12, align: "right", strokeColor: SOURCE_LINK_COLOR,
    groupIds: [idFor("source-link-grp", 0)],
  })];
}

/**
 * Build a bottom-left "Annotations" group: a dashed rectangle with a
 * placeholder text element inside. Always emitted so the user has an
 * obvious editable area.
 */
function buildAnnotations(): ExElement[] {
  const grp = idFor("annotations", 0);
  const rectId = idFor("ann-rect", 0);
  const r = rect({
    id: rectId,
    x: POLISH.annRectX, y: POLISH.annRectY,
    width: POLISH.annRectW, height: POLISH.annRectH,
    strokeColor: ANN_STROKE, backgroundColor: ANN_FILL,
    roundness: { type: 3 }, groupIds: [grp],
  });
  // Force dashed stroke for the annotations frame (factory defaults solid).
  (r as { strokeStyle: ExBase["strokeStyle"] }).strokeStyle = "dashed";
  const labelId = idFor("ann-label", 0);
  const textId = idFor("ann-text", 0);
  return [
    r,
    text({
      id: labelId, text: "Annotations",
      x: POLISH.annRectX + POLISH.annPadX, y: POLISH.annRectY + POLISH.annPadY,
      width: POLISH.annRectW - POLISH.annPadX * 2, fontSize: 14, align: "left",
      strokeColor: "#495057", groupIds: [grp],
    }),
    text({
      id: textId, text: "Add notes here…",
      x: POLISH.annRectX + POLISH.annPadX,
      y: POLISH.annRectY + POLISH.annPadY + 28,
      width: POLISH.annRectW - POLISH.annPadX * 2, fontSize: 13, align: "left",
      strokeColor: SOURCE_LINK_COLOR, groupIds: [grp],
    }),
  ];
}

/** Append the source-link (if any) + annotations group to a scene's elements. */
function appendPolish(elements: ExElement[], sourceNotePath: string | undefined): void {
  for (const el of buildSourceLink(sourceNotePath)) elements.push(el);
  for (const el of buildAnnotations()) elements.push(el);
}

// ── Plasmid emitter ─────────────────────────────────────────────────────────

/**
 * Emit a plasmid scene. Circular: backbone ellipse + feature ellipses
 * scattered around its rim. Linear: backbone line + feature rectangles
 * spaced by start coordinate. A title sits above the diagram.
 */
export function plasmidToExcalidraw(input: PlasmidInput): ExScene {
  const elements: ExElement[] = [];
  const isCircular = input.topology !== "linear";
  const sceneG = idFor("plas", 0);

  elements.push(text({
    id: idFor("lbl", 0),
    text: input.name || "(untitled plasmid)",
    x: PLASMID.centerX - 200, y: 580, width: 400, fontSize: 28,
    groupIds: [sceneG],
  }));

  if (isCircular) {
    elements.push(ellipse({
      id: idFor("plas", 1),
      x: PLASMID.centerX - PLASMID.radius, y: PLASMID.centerY - PLASMID.radius,
      width: PLASMID.radius * 2, height: PLASMID.radius * 2,
      strokeWidth: PLASMID.backboneStroke,
      groupIds: [sceneG],
    }));
    if (Number.isFinite(input.length) && input.length > 0) {
      elements.push(text({
        id: idFor("lbl", 1), text: `${input.length} bp`,
        x: PLASMID.centerX - 80, y: PLASMID.centerY - 20,
        width: 160, fontSize: 20, groupIds: [sceneG],
      }));
    }
    input.features.forEach((feature, index) => {
      const groupIds = [sceneG, idFor("grp-feat", index)];
      const angle = featureMidAngle(feature.start, feature.end, input.length);
      const cx = PLASMID.centerX + PLASMID.radius * Math.cos(angle);
      const cy = PLASMID.centerY + PLASMID.radius * Math.sin(angle);
      const palette = featurePalette(feature.type);
      elements.push(ellipse({
        id: idFor("feat", index),
        x: cx - PLASMID.featureRadius, y: cy - PLASMID.featureRadius,
        width: PLASMID.featureRadius * 2, height: PLASMID.featureRadius * 2,
        strokeColor: palette.stroke, backgroundColor: palette.fill,
        groupIds,
      }));
      const labelOffset = PLASMID.featureRadius + 18;
      const lx = PLASMID.centerX + (PLASMID.radius + labelOffset) * Math.cos(angle);
      const ly = PLASMID.centerY + (PLASMID.radius + labelOffset) * Math.sin(angle);
      elements.push(text({
        id: idFor("lbl", index + 2),
        text: feature.name || feature.type || "feature",
        x: lx - 60, y: ly - 12, width: 120, fontSize: 16, groupIds,
      }));
    });
  } else {
    elements.push(line({
      id: idFor("plas", 1),
      x: PLASMID.linearLeftX, y: PLASMID.linearY,
      width: PLASMID.linearWidth, height: 0,
      points: [[0, 0], [PLASMID.linearWidth, 0]],
      strokeWidth: PLASMID.backboneStroke,
      groupIds: [sceneG],
    }));
    if (Number.isFinite(input.length) && input.length > 0) {
      elements.push(text({
        id: idFor("lbl", 1), text: `${input.length} bp`,
        x: PLASMID.centerX - 80, y: PLASMID.linearY + 60,
        width: 160, fontSize: 20, groupIds: [sceneG],
      }));
    }
    const length = Math.max(input.length || 1, 1);
    input.features.forEach((feature, index) => {
      const groupIds = [sceneG, idFor("grp-feat", index)];
      const palette = featurePalette(feature.type);
      const fs = clamp(feature.start, 0, length);
      const fe = clamp(feature.end, fs, length);
      const x = PLASMID.linearLeftX + (fs / length) * PLASMID.linearWidth;
      const w = Math.max(((fe - fs) / length) * PLASMID.linearWidth, PLASMID.featureBoxW / 2);
      const yOff = (index % 2 === 0 ? -1 : 1) * 70;
      elements.push(rect({
        id: idFor("feat", index),
        x, y: PLASMID.linearY + yOff - PLASMID.featureBoxH / 2,
        width: w, height: PLASMID.featureBoxH,
        strokeColor: palette.stroke, backgroundColor: palette.fill,
        groupIds, roundness: { type: 3 },
      }));
      elements.push(text({
        id: idFor("lbl", index + 2),
        text: feature.name || feature.type || "feature",
        x: x + w / 2 - 60, y: PLASMID.linearY + yOff - 10,
        width: 120, fontSize: 16, groupIds,
      }));
    });
  }

  appendPolish(elements, input.sourceNotePath ?? input.name);
  return makeScene(elements);
}

// ── Graph emitter ───────────────────────────────────────────────────────────

/**
 * Emit a node-link graph. If any node has explicit `x`/`y` we honor them;
 * else nodes lay out on a circle around a fixed origin. Nodes are rounded
 * rectangles with text bound via `containerId`. Edges are arrows with
 * bindings registered on both endpoints' `boundElements`.
 */
export function graphToExcalidraw(input: GraphInput): ExScene {
  const elements: ExElement[] = [];
  const sceneG = idFor("graph", 0);

  if (input.title) {
    elements.push(text({
      id: idFor("lbl", 0), text: input.title,
      x: 400, y: 80, width: 400, fontSize: 28,
      groupIds: [sceneG],
    }));
  }

  const useExplicit = input.nodes.some((n) => Number.isFinite(n.x) && Number.isFinite(n.y));
  const positions = new Map<string, { cx: number; cy: number }>();
  if (useExplicit) {
    for (const n of input.nodes) {
      positions.set(n.id, {
        cx: Number.isFinite(n.x) ? (n.x as number) : 600,
        cy: Number.isFinite(n.y) ? (n.y as number) : 600,
      });
    }
  } else {
    const layoutCenter = { x: 600, y: 600 };
    const radius = Math.max(220, input.nodes.length * 32);
    input.nodes.forEach((n, i) => {
      const a = (i / Math.max(input.nodes.length, 1)) * 2 * Math.PI - Math.PI / 2;
      positions.set(n.id, {
        cx: layoutCenter.x + radius * Math.cos(a),
        cy: layoutCenter.y + radius * Math.sin(a),
      });
    });
  }

  const nodeIdById = new Map<string, string>();
  input.nodes.forEach((n, i) => nodeIdById.set(n.id, idFor("node", i)));

  const boundByOrig = new Map<string, ExBoundElement[]>();
  const edgePlans = input.edges.map((edge, i) => {
    const fromId = nodeIdById.get(edge.source);
    const toId = nodeIdById.get(edge.target);
    if (!fromId || !toId) return null;
    const arrowId = idFor("edge", i);
    appendBound(boundByOrig, edge.source, { id: arrowId, type: "arrow" });
    appendBound(boundByOrig, edge.target, { id: arrowId, type: "arrow" });
    return { edge, arrowId, fromId, toId, index: i };
  });

  input.nodes.forEach((node, i) => {
    const pos = positions.get(node.id) ?? { cx: 600, cy: 600 };
    const nodeId = nodeIdById.get(node.id) ?? idFor("node", i);
    const labelId = idFor("nodelbl", i);
    const x = pos.cx - NODE.width / 2;
    const y = pos.cy - NODE.height / 2;
    const bound: ExBoundElement[] = [
      ...(boundByOrig.get(node.id) ?? []),
      { id: labelId, type: "text" },
    ];
    elements.push(rect({
      id: nodeId, x, y, width: NODE.width, height: NODE.height,
      strokeColor: NODE_STYLE.stroke, backgroundColor: NODE_STYLE.fill,
      roundness: { type: 3 }, groupIds: [sceneG], boundElements: bound,
    }));
    elements.push(text({
      id: labelId, text: node.label || node.id,
      x: x + 8, y: y + 18, width: NODE.width - 16, height: 24,
      fontSize: 18, verticalAlign: "middle",
      containerId: nodeId, groupIds: [sceneG],
    }));
  });

  for (const plan of edgePlans) {
    if (!plan) continue;
    const fromPos = positions.get(plan.edge.source);
    const toPos = positions.get(plan.edge.target);
    if (!fromPos || !toPos) continue;
    elements.push(arrow({
      id: plan.arrowId,
      startBinding: { elementId: plan.fromId, focus: 0, gap: 5 },
      endBinding: { elementId: plan.toId, focus: 0, gap: 5 },
      from: fromPos, to: toPos, groupIds: [sceneG],
    }));
    if (plan.edge.label) {
      elements.push(text({
        id: idFor("edgelbl", plan.index), text: plan.edge.label,
        x: (fromPos.cx + toPos.cx) / 2 - 50, y: (fromPos.cy + toPos.cy) / 2 - 10,
        width: 100, fontSize: 14, groupIds: [sceneG],
      }));
    }
  }

  appendPolish(elements, input.sourceNotePath ?? input.title);
  return makeScene(elements);
}

// ── Connections emitter ─────────────────────────────────────────────────────

/**
 * Emit a Connections-Center scene: a center node ringed by per-lens
 * sectors. Each lens picks its color from `LENS_PALETTE`; the center
 * uses an emphasis style (thicker stroke, warm fill).
 */
export function connectionsToExcalidraw(input: ConnectionsInput): ExScene {
  const elements: ExElement[] = [];
  const sceneG = idFor("conn", 0);
  const center = { x: 1000, y: 1000 };

  const lenses = input.lenses.length > 0
    ? [...input.lenses]
    : (["notebook", "lineage", "construction", "similarity", "provenance"] as const);

  const buckets = new Map<string, typeof input.nodes[number][]>();
  let centerNode: typeof input.nodes[number] | null = null;
  for (const node of input.nodes) {
    if (node.isCenter) { centerNode = node; continue; }
    const list = buckets.get(node.lens) ?? [];
    list.push(node);
    buckets.set(node.lens, list);
  }

  elements.push(text({
    id: idFor("lbl", 0),
    text: input.centerNoteName ? `Connections — ${input.centerNoteName}` : "Connections",
    x: 700, y: 540, width: 600, fontSize: 28, groupIds: [sceneG],
  }));

  const centerId = idFor("node", 0);
  elements.push(rect({
    id: centerId,
    x: center.x - NODE.width / 2, y: center.y - NODE.height / 2,
    width: NODE.width, height: NODE.height,
    strokeColor: CENTER_STYLE.stroke, backgroundColor: CENTER_STYLE.fill,
    strokeWidth: 4, roundness: { type: 3 }, groupIds: [sceneG],
  }));
  elements.push(text({
    id: idFor("nodelbl", 0),
    text: centerNode?.label ?? input.centerNoteName ?? "(center)",
    x: center.x - NODE.width / 2 + 8, y: center.y - NODE.height / 2 + 18,
    width: NODE.width - 16, height: 24, fontSize: 18,
    verticalAlign: "middle", containerId: centerId, groupIds: [sceneG],
  }));

  let nodeIndex = 1, edgeIndex = 0, labelIndex = 1;
  const radius = 380;
  const sectorCount = Math.max(lenses.length, 1);
  const idByOrig = new Map<string, string>();
  if (centerNode) idByOrig.set(centerNode.id, centerId);

  lenses.forEach((lens, lensIndex) => {
    const lensNodes = buckets.get(lens) ?? [];
    if (lensNodes.length === 0) return;
    const palette = LENS_PALETTE[lens] ?? LENS_FALLBACK;
    const sStart = (lensIndex / sectorCount) * 2 * Math.PI - Math.PI / 2;
    const sEnd = ((lensIndex + 1) / sectorCount) * 2 * Math.PI - Math.PI / 2;

    lensNodes.forEach((node, j) => {
      const fraction = (j + 0.5) / lensNodes.length;
      const angle = sStart + fraction * (sEnd - sStart);
      const cx = center.x + radius * Math.cos(angle);
      const cy = center.y + radius * Math.sin(angle);
      const nodeId = idFor("node", nodeIndex);
      idByOrig.set(node.id, nodeId);
      const labelId = idFor("nodelbl", nodeIndex);
      elements.push(rect({
        id: nodeId,
        x: cx - NODE.width / 2, y: cy - NODE.height / 2,
        width: NODE.width, height: NODE.height,
        strokeColor: palette.stroke, backgroundColor: palette.fill,
        roundness: { type: 3 },
        groupIds: [sceneG, idFor("grp-lens", lensIndex)],
      }));
      elements.push(text({
        id: labelId, text: node.label || node.id,
        x: cx - NODE.width / 2 + 8, y: cy - NODE.height / 2 + 18,
        width: NODE.width - 16, height: 24, fontSize: 16,
        verticalAlign: "middle", containerId: nodeId,
        groupIds: [sceneG, idFor("grp-lens", lensIndex)],
      }));
      nodeIndex += 1;
    });

    const midAngle = (sStart + sEnd) / 2;
    const labelRadius = radius + 70;
    const lx = center.x + labelRadius * Math.cos(midAngle);
    const ly = center.y + labelRadius * Math.sin(midAngle);
    elements.push(text({
      id: idFor("lbl", labelIndex++),
      text: lens.toUpperCase(),
      x: lx - 60, y: ly - 12, width: 120, fontSize: 14,
      strokeColor: palette.stroke,
      groupIds: [sceneG, idFor("grp-lens", lensIndex)],
    }));
  });

  for (const edge of input.edges) {
    const fromNodeId = idByOrig.get(edge.source);
    const toNodeId = idByOrig.get(edge.target);
    if (!fromNodeId || !toNodeId) continue;
    const fromPos = nodeCenterFromElements(elements, fromNodeId);
    const toPos = nodeCenterFromElements(elements, toNodeId);
    if (!fromPos || !toPos) continue;
    const palette = LENS_PALETTE[edge.lens] ?? LENS_FALLBACK;
    elements.push(arrow({
      id: idFor("edge", edgeIndex++),
      startBinding: { elementId: fromNodeId, focus: 0, gap: 5 },
      endBinding: { elementId: toNodeId, focus: 0, gap: 5 },
      from: fromPos, to: toPos,
      strokeColor: palette.stroke, groupIds: [sceneG],
    }));
  }

  appendPolish(elements, input.sourceNotePath ?? input.centerNoteName);
  return makeScene(elements);
}

// ── Inventory↔plasmid emitter ───────────────────────────────────────────────

/**
 * Emit a two-column inventory↔plasmid scene. Items go in the left column,
 * plasmids in the right; arrows connect items to their linked plasmids.
 */
export function inventoryGraphToExcalidraw(input: InventoryGraphInput): ExScene {
  const elements: ExElement[] = [];
  const sceneG = idFor("inv", 0);

  elements.push(text({
    id: idFor("lbl", 0), text: "Inventory ↔ Plasmids",
    x: 500, y: 80, width: 400, fontSize: 28, groupIds: [sceneG],
  }));

  const leftX = 220, rightX = 820, startY = 200, rowH = 90;
  const itemId = new Map<string, string>();
  const plasId = new Map<string, string>();
  const itemPos = new Map<string, { cx: number; cy: number }>();
  const plasPos = new Map<string, { cx: number; cy: number }>();
  const boundByNodeId = new Map<string, ExBoundElement[]>();

  input.items.forEach((item, i) => {
    itemId.set(item.id, idFor("invitem", i));
    itemPos.set(item.id, { cx: leftX, cy: startY + i * rowH });
  });
  input.plasmids.forEach((p, i) => {
    plasId.set(p.id, idFor("invplas", i));
    plasPos.set(p.id, { cx: rightX, cy: startY + i * rowH });
  });

  // Plan edges first so we can register `boundElements` on each endpoint.
  const edgePlans: Array<{
    arrowId: string; fromNodeId: string; toNodeId: string;
    fromPos: { cx: number; cy: number }; toPos: { cx: number; cy: number };
  }> = [];
  let edgeC = 0;
  for (const item of input.items) {
    const fromNodeId = itemId.get(item.id);
    const fromPos = itemPos.get(item.id);
    if (!fromNodeId || !fromPos) continue;
    for (const ref of item.linkedPlasmids ?? []) {
      const toNodeId = plasId.get(ref);
      const toPos = plasPos.get(ref);
      if (!toNodeId || !toPos) continue;
      const arrowId = idFor("edge", edgeC++);
      edgePlans.push({ arrowId, fromNodeId, toNodeId, fromPos, toPos });
      appendBound(boundByNodeId, fromNodeId, { id: arrowId, type: "arrow" });
      appendBound(boundByNodeId, toNodeId, { id: arrowId, type: "arrow" });
    }
  }

  input.items.forEach((item, i) => {
    const nodeId = itemId.get(item.id);
    const pos = itemPos.get(item.id);
    if (!nodeId || !pos) return;
    const labelId = idFor("invitemlbl", i);
    const bound = [
      ...(boundByNodeId.get(nodeId) ?? []),
      { id: labelId, type: "text" as const },
    ];
    elements.push(rect({
      id: nodeId,
      x: pos.cx - NODE.width / 2, y: pos.cy - NODE.height / 2,
      width: NODE.width, height: NODE.height,
      strokeColor: "#1971c2", backgroundColor: "#a5d8ff",
      roundness: { type: 3 },
      groupIds: [sceneG, idFor("grp-item", i)],
      boundElements: bound,
    }));
    elements.push(text({
      id: labelId, text: item.name || item.id,
      x: pos.cx - NODE.width / 2 + 8, y: pos.cy - NODE.height / 2 + 18,
      width: NODE.width - 16, height: 24, fontSize: 16,
      verticalAlign: "middle", containerId: nodeId,
      groupIds: [sceneG, idFor("grp-item", i)],
    }));
  });

  input.plasmids.forEach((p, i) => {
    const nodeId = plasId.get(p.id);
    const pos = plasPos.get(p.id);
    if (!nodeId || !pos) return;
    const labelId = idFor("invplaslbl", i);
    const bound = [
      ...(boundByNodeId.get(nodeId) ?? []),
      { id: labelId, type: "text" as const },
    ];
    elements.push(rect({
      id: nodeId,
      x: pos.cx - NODE.width / 2, y: pos.cy - NODE.height / 2,
      width: NODE.width, height: NODE.height,
      strokeColor: "#2f9e44", backgroundColor: "#b2f2bb",
      roundness: { type: 3 },
      groupIds: [sceneG, idFor("grp-plas", i)],
      boundElements: bound,
    }));
    elements.push(text({
      id: labelId, text: p.name || p.id,
      x: pos.cx - NODE.width / 2 + 8, y: pos.cy - NODE.height / 2 + 18,
      width: NODE.width - 16, height: 24, fontSize: 16,
      verticalAlign: "middle", containerId: nodeId,
      groupIds: [sceneG, idFor("grp-plas", i)],
    }));
  });

  for (const plan of edgePlans) {
    elements.push(arrow({
      id: plan.arrowId,
      startBinding: { elementId: plan.fromNodeId, focus: 0, gap: 5 },
      endBinding: { elementId: plan.toNodeId, focus: 0, gap: 5 },
      from: plan.fromPos, to: plan.toPos, groupIds: [sceneG],
    }));
  }

  appendPolish(elements, input.sourceNotePath);
  return makeScene(elements);
}

// ── Wrappers ────────────────────────────────────────────────────────────────

/**
 * Wrap a scene into an `.excalidraw.md` payload. The
 * Obsidian-Excalidraw-Plugin parses raw JSON on first open and
 * recompresses on save, so we do not need to ship LZ-String.
 *
 * `options.sourceNoteName` — if set, emits a clickable
 * `Source: [[name]]` wiki-link line outside the JSON code block so the
 * deeplink works even when the Excalidraw plugin is disabled.
 *
 * `options.lastExportAt` — when set, stamps the epoch-ms
 * timestamp into frontmatter as `last-export-at: <ms>`. Excalidraw export
 * commands use this on the NEXT export to detect whether the user
 * edited the scene since the previous export (compare against
 * `file.stat.mtime`); if so, they prompt before overwriting.
 */
export function wrapForObsidian(
  scene: ExScene,
  options?: { textElements?: string; sourceNoteName?: string; lastExportAt?: number },
): string {
  const t = options?.textElements ?? "";
  const src = (options?.sourceNoteName ?? "").trim();
  const lastExportAt = options?.lastExportAt;
  const out = [
    "---",
    "excalidraw-plugin: parsed",
    "tags: [excalidraw, molbio]",
  ];
  if (typeof lastExportAt === "number" && Number.isFinite(lastExportAt)) {
    // ms-precision UTC epoch — same shape Obsidian's metadataCache
    // exposes via `frontmatter["last-export-at"]`. Readers compare
    // against `file.stat.mtime` to detect user edits between exports.
    out.push(`last-export-at: ${Math.floor(lastExportAt)}`);
  }
  out.push("---", "");
  if (src) {
    out.push(`Source: [[${src}]]`, "");
  }
  out.push(
    "# Excalidraw Data",
    "",
    "## Text Elements",
    t,
    "%%",
    "## Drawing",
    "```json",
    JSON.stringify(scene),
    "```",
    "%%",
    "",
  );
  return out.join("\n");
}

/** Bare JSON for excalidraw.com or any vanilla Excalidraw client. */
export function toRawJson(scene: ExScene): string { return JSON.stringify(scene); }

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeScene(elements: ExElement[]): ExScene {
  return {
    type: "excalidraw", version: 2, source: SOURCE_URL,
    elements,
    appState: { gridSize: null, viewBackgroundColor: "#ffffff" },
    files: {},
  };
}

function idFor(prefix: string, index: number): string { return `${prefix}-${index}`; }

/**
 * Polar mid-angle for a feature on a circular plasmid. `(start + end) / 2`
 * mod `length`, mapped to radians with a −π/2 offset so 0 bp sits at the
 * top of the canvas. Falls back to angle=0 for non-positive `length`.
 */
function featureMidAngle(start: number, end: number, length: number): number {
  const total = Math.max(length, 1);
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const mid = (lo + hi) / 2;
  const fraction = (((mid % total) + total) % total) / total;
  return fraction * 2 * Math.PI - Math.PI / 2;
}

function featurePalette(type: string): { stroke: string; fill: string } {
  for (const e of FEATURE_PALETTE) {
    if (e.pattern.test(type)) return { stroke: e.stroke, fill: e.fill };
  }
  return DEFAULT_FEAT;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  if (value < lo) return lo;
  if (value > hi) return hi;
  return value;
}

function appendBound(store: Map<string, ExBoundElement[]>, key: string, entry: ExBoundElement): void {
  const list = store.get(key) ?? [];
  list.push(entry);
  store.set(key, list);
}

function nodeCenterFromElements(
  elements: readonly ExElement[],
  id: string,
): { cx: number; cy: number } | null {
  for (const el of elements) {
    if (el.id !== id) continue;
    if (el.type !== "rectangle" && el.type !== "ellipse") continue;
    return { cx: el.x + el.width / 2, cy: el.y + el.height / 2 };
  }
  return null;
}
