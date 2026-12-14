/** Deterministic SnapGene DNA TLV encoder; no filesystem or Obsidian access. */
import type { Plasmid } from "./types";

export const SNAPGENE_EXPORT_DISCLOSURE = "Includes DNA, topology, feature names, types, strands, ranges and feature notes. Left out: record notes, primers, custom colors, imported GenBank qualifiers, source history and plugin metadata. Share leaves out .dna files because it cannot check them for private data.";

/** Validate without encoding: the dialog can review before privacy consent. */
export function validateSnapGeneExport(plasmid: Plasmid): void {
  if (!plasmid.sequence || !/^[ACGTRYSWKMBDHVN]+$/.test(plasmid.sequence)) {
    throw new Error("SnapGene export needs a stored uppercase DNA sequence with valid IUPAC bases.");
  }
  if (plasmid.sequence.length !== plasmid.length || plasmid.length > 10_000_000) {
    throw new Error("SnapGene export needs a matching sequence length of at most 10,000,000 bp.");
  }
  if (plasmid.topology !== "circular" && plasmid.topology !== "linear") throw new Error("SnapGene export needs circular or linear topology.");
  if (plasmid.multipart?.features.length || plasmid.features.some(f => "multipartRecordId" in f)) {
    throw new Error("SnapGene export cannot preserve multipart annotations. Export GenBank instead.");
  }
  if (plasmid.features.length > 100_000) throw new Error("SnapGene export supports at most 100,000 features.");
  for (const f of plasmid.features) {
    if (![f.start, f.end].every(n => Number.isSafeInteger(n) && n >= 1 && n <= plasmid.length)
      || (plasmid.topology === "linear" && f.start > f.end) || ![1, -1, 0].includes(f.strand)) {
      throw new Error(`SnapGene export has invalid coordinates or strand for feature "${f.name}".`);
    }
    for (const value of [f.name, f.type, f.notes ?? ""]) {
      if (/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value)) {
        throw new Error("SnapGene feature names, types and notes must contain valid XML characters.");
      }
    }
    if (!f.name || !f.type) throw new Error("SnapGene features need a name and type.");
  }
}

function xmlAttribute(value: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "\n": "&#10;", "\r": "&#13;", "\t": "&#9;" };
  return value.replace(/[&<>"'\n\r\t]/g, char => entities[char]);
}

/** Canonical cookie, DNA and uncompressed Features XML, in stable source order. */
export function encodeSnapGeneDna(plasmid: Plasmid): ArrayBuffer {
  validateSnapGeneExport(plasmid);
  const encoder = new TextEncoder();
  const features = plasmid.features.map((f, id) => {
    const ranges = f.start <= f.end ? [[f.start, f.end]] : [[f.start, plasmid.length], [1, f.end]];
    // Readers of the format require Segment.color. Use a neutral default; plugin
    // CSS colors are intentionally excluded and disclosed by the dialog.
    const segments = ranges.map(([start, end]) => `<Segment range="${start}-${end}" color="#808080" type="standard" translated="${f.type === "CDS" ? 1 : 0}"/>`).join("");
    const note = f.notes === undefined ? "" : `<Q name="note"><V text="${xmlAttribute(f.notes)}"/></Q>`;
    return `<Feature recentID="${id}" name="${xmlAttribute(f.name)}" directionality="${f.strand === -1 ? 2 : f.strand === 1 ? 1 : 0}" type="${xmlAttribute(f.type)}" allowSegmentOverlaps="0" consecutiveTranslationNumbering="1">${segments}${note}</Feature>`;
  }).join("");
  const xml = encoder.encode(`<Features nextValidID="${plasmid.features.length}">${features}</Features>`);
  if (xml.byteLength > 32 * 1024 * 1024) throw new Error("SnapGene feature XML exceeds 32 MiB. Export fewer annotations.");
  // The cookie's payload is the magic string, then uint16 DNA type/version/version.
  const cookie = new Uint8Array([...encoder.encode("SnapGene"), 0, 1, 0, 14, 0, 14]);
  const dna = new Uint8Array(plasmid.length + 1);
  // Bit 1 is double-stranded DNA; this workbench models plasmids and DNA fragments.
  dna[0] = 2 | (plasmid.topology === "circular" ? 1 : 0);
  dna.set(encoder.encode(plasmid.sequence!), 1);
  const packets: Array<[number, Uint8Array]> = [[0x09, cookie], [0x00, dna]];
  // An empty <Features/> packet trips readers that expect a Feature child.
  if (plasmid.features.length) packets.push([0x0a, xml]);
  const output = new Uint8Array(packets.reduce((size, [, payload]) => size + 5 + payload.byteLength, 0));
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const [type, payload] of packets) {
    output[offset] = type;
    view.setUint32(offset + 1, payload.byteLength, false);
    output.set(payload, offset + 5);
    offset += 5 + payload.byteLength;
  }
  return output.buffer;
}
