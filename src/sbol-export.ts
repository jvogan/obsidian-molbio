/**
 * sbol-export.ts - Minimal SBOL3 JSON-LD export for constructs and features.
 */

export interface SbolFeatureInput {
  name: string;
  start: number;
  end: number;
  strand?: 1 | -1 | "+" | "-";
  type?: string;
  id?: string;
}

export interface SbolExportInput {
  id: string;
  name?: string;
  sequence: string;
  /** Source topology, usually circular or linear. */
  topology?: string;
  features?: readonly SbolFeatureInput[];
  namespace?: string;
}

export interface SbolExportResult {
  id: string;
  mediaType: "application/ld+json";
  content: string;
  json: Record<string, unknown>;
  warnings: string[];
}

const SBOL_NS = "http://sbols.org/v3#";
const SBOL_CONTEXT = {
  sbol: SBOL_NS,
  xsd: "http://www.w3.org/2001/XMLSchema#",
  displayId: "sbol:displayId",
  name: "sbol:name",
  type: { "@id": "sbol:type", "@type": "@id" },
  role: { "@id": "sbol:role", "@type": "@id" },
  hasNamespace: { "@id": "sbol:hasNamespace", "@type": "@id" },
  hasSequence: { "@id": "sbol:hasSequence", "@type": "@id" },
  hasFeature: "sbol:hasFeature",
  hasLocation: "sbol:hasLocation",
  elements: "sbol:elements",
  encoding: { "@id": "sbol:encoding", "@type": "@id" },
  start: { "@id": "sbol:start", "@type": "xsd:integer" },
  end: { "@id": "sbol:end", "@type": "xsd:integer" },
  order: { "@id": "sbol:order", "@type": "xsd:integer" },
  orientation: { "@id": "sbol:orientation", "@type": "@id" },
} as const;

const SBO_DNA = "https://identifiers.org/SBO:0000251";
const SO_LINEAR = "https://identifiers.org/SO:0000987";
const SO_CIRCULAR = "https://identifiers.org/SO:0000988";
const IUPAC_DNA_ENCODING = "https://identifiers.org/edam:format_1207";

interface NormalizedSbolLocation {
  id: string;
  start: number;
  end: number;
  order?: number;
}

interface NormalizedSbolFeature {
  id: string;
  name: string;
  strand: 1 | -1;
  type?: string;
  locations: NormalizedSbolLocation[];
}

export function buildSbol3Export(input: SbolExportInput): SbolExportResult {
  if (!input || typeof input !== "object") throw new Error("SBOL export input is required");
  const id = safeId(input.id);
  if (!id) throw new Error("id is required");
  const sequence = cleanSequence(input.sequence);
  if (!sequence) throw new Error("sequence is required");
  const namespace = normalizeNamespace(input.namespace);
  const topology = normalizeTopology(input.topology);
  const componentId = joinIri(namespace, id);
  // Sequence is a TopLevel object, so its identity must be a namespace sibling
  // rather than a child of the Component identity (SBOL URL structure rule).
  const sequenceId = joinIri(namespace, `${id}_sequence`);
  const warnings: string[] = [];
  const features = normalizeFeatures(input.features ?? [], sequence.length, topology, warnings);
  const component = {
    "@id": componentId,
    "@type": "sbol:Component",
    displayId: id,
    name: clean(input.name) || id,
    hasNamespace: namespace,
    type: [SBO_DNA],
    role: [topology === "circular" ? SO_CIRCULAR : SO_LINEAR],
    hasSequence: [{ "@id": sequenceId }],
    hasFeature: features.map((feature) => {
      const featureId = `${componentId}/${feature.id}`;
      return {
        "@id": featureId,
        "@type": "sbol:SequenceFeature",
        displayId: feature.id,
        name: feature.name,
        role: [featureRole(feature.type)],
        hasLocation: feature.locations.map((location) => ({
          "@id": `${featureId}/${location.id}`,
          "@type": "sbol:Range",
          displayId: location.id,
          start: location.start,
          end: location.end,
          ...(location.order == null ? {} : { order: location.order }),
          orientation: feature.strand === -1
            ? `${SBOL_NS}reverseComplement`
            : `${SBOL_NS}inline`,
          hasSequence: { "@id": sequenceId },
        })),
      };
    }),
  };
  const sequenceObject = {
    "@id": sequenceId,
    "@type": "sbol:Sequence",
    displayId: `${id}_sequence`,
    hasNamespace: namespace,
    elements: sequence,
    encoding: IUPAC_DNA_ENCODING,
  };
  const json = {
    "@context": SBOL_CONTEXT,
    "@graph": [component, sequenceObject],
  };
  return {
    id,
    mediaType: "application/ld+json",
    content: JSON.stringify(json, null, 2),
    json,
    warnings,
  };
}

function normalizeFeatures(
  features: readonly SbolFeatureInput[],
  length: number,
  topology: "circular" | "linear",
  warnings: string[],
): NormalizedSbolFeature[] {
  const out: NormalizedSbolFeature[] = [];
  const usedIds = new Set<string>();
  features.forEach((feature, index) => {
    if (!feature || typeof feature !== "object") {
      warnings.push(`Skipped feature ${index + 1} because it is not an object.`);
      return;
    }
    const name = clean(feature.name) || `feature-${index + 1}`;
    const start = feature.start;
    const end = feature.end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1 || start > length || end > length) {
      warnings.push(`Skipped feature "${name}" with invalid coordinates ${feature.start}..${feature.end}.`);
      return;
    }
    if (start > end && topology !== "circular") {
      warnings.push(`Skipped origin-wrapping feature "${name}" on a linear sequence.`);
      return;
    }
    if (feature.strand != null && feature.strand !== 1 && feature.strand !== -1 && feature.strand !== "+" && feature.strand !== "-") {
      warnings.push(`Skipped feature "${name}" with invalid strand ${String(feature.strand)}.`);
      return;
    }
    const strand: 1 | -1 = feature.strand === -1 || feature.strand === "-" ? -1 : 1;
    const baseId = safeId(feature.id ?? name) || `feature_${index + 1}`;
    const id = uniqueId(baseId, usedIds);
    const locationRanges = start <= end
      ? [{ start, end }]
      : strand === -1
        ? [{ start: 1, end }, { start, end: length }]
        : [{ start, end: length }, { start: 1, end }];
    out.push({
      id,
      name,
      strand,
      type: clean(feature.type) || undefined,
      locations: locationRanges.map((range, locationIndex) => ({
        id: `location_${locationIndex + 1}`,
        ...range,
        ...(locationRanges.length > 1 ? { order: locationIndex + 1 } : {}),
      })),
    });
  });
  return out;
}

function featureRole(type: string | undefined): string {
  const cleanType = clean(type).toLowerCase();
  if (cleanType === "promoter") return "https://identifiers.org/SO:0000167";
  if (cleanType === "terminator") return "https://identifiers.org/SO:0000141";
  if (cleanType === "cds" || cleanType === "coding") return "https://identifiers.org/SO:0000316";
  if (cleanType === "primer") return "https://identifiers.org/SO:0000112";
  return "https://identifiers.org/SO:0000110";
}

function safeId(value: string): string {
  const normalized = clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // SBOL 3.1 Identified.displayId values may contain only alphanumeric or
  // underscore characters and MUST NOT begin with a digit. Prefix numeric
  // identifiers after sanitization so URL identities and displayIds remain
  // validator-compliant instead of exporting a subtly invalid document.
  return normalized && /^[0-9]/.test(normalized) ? `id_${normalized}` : normalized;
}

function cleanSequence(sequence: unknown): string {
  if (typeof sequence !== "string") return "";
  const normalized = sequence.replace(/\s+/g, "").toUpperCase();
  const invalid = normalized.match(/[^ACGTRYKMSWBDHVN]/);
  if (invalid) {
    throw new Error(`sequence contains invalid DNA symbol ${JSON.stringify(invalid[0])}`);
  }
  return normalized;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeNamespace(value: unknown): string {
  const namespace = clean(value) || "https://obsidian-molbio.local/sbol/";
  try {
    // URL accepts both ordinary URLs and standards-compliant IRI schemes such
    // as urn:. The constructor also rejects relative or malformed identities.
    new URL(namespace);
  } catch {
    throw new Error("namespace must be an absolute IRI");
  }
  return namespace;
}

function normalizeTopology(value: unknown): "circular" | "linear" {
  if (value == null || value === "linear") return "linear";
  if (value === "circular") return "circular";
  throw new Error("topology must be circular or linear");
}

function joinIri(namespace: string, localId: string): string {
  return `${namespace}${/[/#]$/.test(namespace) ? "" : "/"}${localId}`;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  let suffix = 2;
  while (used.has(id)) id = `${base}_${suffix++}`;
  used.add(id);
  return id;
}
