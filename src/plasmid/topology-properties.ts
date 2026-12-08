import { plasmidPropertiesBoundary } from "./feature-yaml";
import type { Topology } from "./types";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "./yaml-browser";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { storedCloningMetadataJsonRange } from "../cloning-note-metadata";
import { GENERATED_PROPERTY_VALUES_KEY } from "../util/generated-property-values";

// Kept apart from topology-source so Undo and Redo can replay saved topology fields
// without pulling in the map parser (which needs Obsidian's YAML reader).
const PROPERTIES = ["topology", "molbio-topology"] as const;
export type TopologyProperties = Readonly<Record<string, string>>;
export type TopologyPropertyChange = { before: TopologyProperties; after: TopologyProperties };
export type ScalarPatch = { start: number; end: number; text: string };

export function topologyFields(source: string) {
  const fields = new Map<string, ScalarPatch & { value: unknown; replacement?: (topology: Topology) => string }>();
  function collect(start: number, end: number, hidden: boolean): void {
    const document = parseDocument(source.slice(start, end), { logLevel: "silent", stringKeys: true });
    const root = hidden && isMap(document.contents) ? document.contents.get("metadata", true) : document.contents;
    const label = hidden ? "record fields" : "properties";
    if (!hidden && !root && !document.errors.length) return;
    if (!isMap(root) || document.errors.length) throw new Error(`The note's ${label} could not be read.`);
    const markers = root.get(GENERATED_PROPERTY_VALUES_KEY, true);
    if (markers !== undefined && !isMap(markers) && !(isScalar(markers) && markers.value === null)) {
      throw new Error(`The note's ${label} could not be read.`);
    }
    const store = hidden ? "record" : "property";
    for (const [role, map] of [["value", root], ["marker", markers]] as const) {
      if (!isMap(map)) continue;
      for (const key of PROPERTIES) {
        const node = map.get(key, true);
        if (node === undefined) continue;
        const scalar = isScalar(node) && !node.anchor && !node.tag
          && node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED";
        const range = isScalar(node) || isMap(node) || isSeq(node) || isAlias(node) ? node.range : undefined;
        if (!range || (role === "value" && !scalar)) {
          throw new Error("The topology field must be a plain or quoted value to change it here.");
        }
        const tokenStart = start + range[0];
        const tokenEnd = start + range[1];
        let from = tokenStart;
        let to = tokenEnd;
        // Include the horizontal separators so replay can restore a blank value exactly.
        while (from > start && /[ \t]/.test(source[from - 1])) from--;
        while (to < end && /[ \t]/.test(source[to])) to++;
        const replacement = scalar ? (topology: Topology) => {
          const value = hidden || node.type === "QUOTE_DOUBLE" ? JSON.stringify(topology)
            : node.type === "QUOTE_SINGLE" ? `'${topology}'` : topology;
          const before = source.slice(from, tokenStart) || (source[from - 1] === ":" ? " " : "");
          const after = source.slice(tokenEnd, to) || (source[to] === "#" ? " " : "");
          return before + value + after;
        } : undefined;
        fields.set(`${store}:${role}:${key}`, {
          start: from, end: to, text: source.slice(from, to), value: scalar ? node.value : undefined, replacement,
        });
      }
    }
  }

  const boundary = plasmidPropertiesBoundary(source);
  if (boundary?.closedEnd !== undefined) collect(boundary.start, boundary.end, false);
  else if (boundary && parseSourceFrontmatter(source.slice(0, boundary.end)).present) {
    throw new Error("The note's properties could not be read.");
  }
  const bodyStart = boundary?.closedEnd ?? boundary?.start ?? 0;
  const record = storedCloningMetadataJsonRange(source.slice(bodyStart));
  if (record) collect(bodyStart + record.start, bodyStart + record.end, true);
  return fields;
}

export function applyPatches(source: string, patches: ScalarPatch[]): string {
  for (const { start, end, text } of patches.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + text + source.slice(end);
  }
  return source;
}

/** Capture the exact values and separators for guarded history, in both stores. */
export function readTopologyProperties(source: string): TopologyProperties {
  return Object.fromEntries([...topologyFields(source)].map(([id, field]) => [id, field.text]));
}

export function replayTopologyProperties(source: string, change: TopologyPropertyChange): string | null {
  try {
    const fields = topologyFields(source);
    if (fields.size !== Object.keys(change.after).length) return null;
    const patches: ScalarPatch[] = [];
    for (const [id, field] of fields) {
      if (field.text !== change.after[id] || !Object.hasOwn(change.before, id)) return null;
      if (field.text !== change.before[id]) patches.push({ ...field, text: change.before[id] });
    }
    const restored = applyPatches(source, patches);
    const checked = readTopologyProperties(restored);
    return Object.keys(checked).length === fields.size
      && Object.entries(checked).every(([id, text]) => text === change.before[id]) ? restored : null;
  } catch {
    return null;
  }
}
