import { locatePlasmidBlock } from "./feature-yaml";
import { hasGenBankCodingContext, sanitizeRetainedGenBankTranslation } from "./genbank-qualifiers";
import { parsePlasmidBlock } from "./parse";
import type { Plasmid, Topology } from "./types";
import { applyPatches, topologyFields, type ScalarPatch } from "./topology-properties";
import { isMap, isScalar, parseDocument } from "./yaml-browser";

export const LINEAR_ENDS_NOTICE = "A linear molecule has two ends, so features that cross the origin must be split or moved first.";
export { readTopologyProperties, type TopologyProperties, type TopologyPropertyChange } from "./topology-properties";

export function topologyChangeRefusal(plasmid: Plasmid, topology: Topology): string | null {
  if (topology === "linear" && plasmid.features.some(feature => feature.start > feature.end)) return LINEAR_ENDS_NOTICE;
  if (plasmid.multipart) return "This plasmid has imported joined features that are bound to its current topology.";
  const next = { ...plasmid, topology };
  if (plasmid.features.some(feature => hasGenBankCodingContext(feature)
    || sanitizeRetainedGenBankTranslation(plasmid, feature).notes
    !== sanitizeRetainedGenBankTranslation(next, feature).notes)) {
    return "This plasmid has imported coding annotations that depend on its current topology.";
  }
  return null;
}

/** Keep existing copies and their matching generation markers in step. */
function syncTopologyProperties(source: string, topology: Topology): string {
  const fields = topologyFields(source);
  const patches: ScalarPatch[] = [];
  const visible = fields.get("property:value:topology");
  const changed = new Set<string>();
  for (const [id, field] of fields) {
    if (!field.replacement || field.value === topology) continue;
    if (id.includes(":marker:")) {
      const [store, , key] = id.split(":");
      const direct = fields.get(`property:value:${key}`) ?? fields.get(`record:value:${key}`);
      // The canonical marker also serves as a fallback for a visible alias.
      const hasVisibleMarker = fields.has(`${store}:marker:topology`);
      const owners = [key === "topology" || !hasVisibleMarker ? visible : undefined, direct, visible];
      if (!owners.some(owner => owner && Object.is(owner.value, field.value))) continue;
    }
    changed.add(id);
    patches.push({ ...field, text: field.replacement(topology) });
  }
  const next = applyPatches(source, patches);
  const checked = topologyFields(next);
  if (fields.size !== checked.size || [...fields].some(([id, field]) =>
    changed.has(id) ? checked.get(id)?.value !== topology : checked.get(id)?.text !== field.text)) {
    throw new Error("The topology field could not be updated safely.");
  }
  return next;
}

/** Change only topology in the first map and its existing Properties copies. */
export function changeTopologyInSource(source: string, topology: Topology): string {
  const { bodyStart, bodyEnd } = locatePlasmidBlock(source);
  const body = source.slice(bodyStart, bodyEnd);
  const parsed = parsePlasmidBlock(body);
  if (!parsed.ok) throw new Error("The plasmid map could not be read.");
  if (parsed.plasmid.topology === topology) return source;
  const refusal = topologyChangeRefusal(parsed.plasmid, topology);
  if (refusal) throw new Error(refusal);
  const next = patchMapTopology(body, topology);
  const updated = parsePlasmidBlock(next);
  if (!updated.ok || updated.plasmid.topology !== topology) throw new Error("The topology field could not be updated safely.");
  return syncTopologyProperties(source.slice(0, bodyStart) + next + source.slice(bodyEnd), topology);
}

function patchMapTopology(body: string, topology: Topology): string {
  const options = { logLevel: "silent", stringKeys: true } as const;
  let document = parseDocument(body, options);
  if (document.errors.length) {
    // Match the map parser's same-width handling of old bare strand glyphs.
    const yaml = body.replace(/(\bstrand[ \t]*:[ \t]*)[+-](?=[ \t]*(?:[,}\r\n]|$))/g, (_match, prefix: string) => `${prefix}1`);
    if (yaml !== body) document = parseDocument(yaml, options);
  }
  const root = document.contents;
  if (document.errors.length || !isMap(root)) throw new Error("The topology field could not be updated safely.");

  const node = root.get("topology", true);
  if (node === undefined && root.range) {
    const start = root.range[0] + (root.flow ? 1 : 0);
    const lineStart = body.lastIndexOf("\n", start - 1) + 1;
    const newline = body.includes("\r\n") ? "\r\n" : "\n";
    const separator = root.flow ? ", " : newline + body.slice(lineStart, start);
    return applyPatches(body, [{ start, end: start, text: `topology: ${topology}${separator}` }]);
  }
  if (!isScalar(node) || !node.range || node.anchor || node.tag
    || node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") {
    throw new Error("The topology field must be a plain or quoted value to change it here.");
  }
  const [start, end] = node.range;
  const value = node.type === "QUOTE_DOUBLE" ? `"${topology}"` : node.type === "QUOTE_SINGLE" ? `'${topology}'` : topology;
  return applyPatches(body, [{
    start, end,
    text: (body[start - 1] === ":" ? " " : "") + value + (body[end] === "#" ? " " : ""),
  }]);
}
