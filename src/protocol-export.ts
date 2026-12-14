/**
 * protocol-export.ts - Pure protocol export helpers for plate-driven workflows.
 */

import type { PlateMap } from "./plate-map";

export interface ProtocolExportResult {
  pathHint: string;
  mediaType: string;
  content: string;
  warnings: string[];
}

export interface OpentronsExportInput {
  plate: PlateMap;
  protocolName?: string;
  author?: string;
  description?: string;
}

export interface LabopExportInput {
  plate: PlateMap;
  protocolName?: string;
  namespace?: string;
}

export function buildOpentronsProtocolExport(input: OpentronsExportInput): ProtocolExportResult {
  if (!input || typeof input !== "object") throw new Error("Opentrons export input is required");
  const plate = requirePlate(input.plate, "Opentrons");
  const name = clean(input.protocolName) || `${plate.title} setup`;
  const wells = plate.wells.filter((well) => well.status !== "empty");
  const labwareName = plate.format === "384"
    ? "corning_384_wellplate_112ul_flat"
    : "corning_96_wellplate_360ul_flat";
  const lines = [
    "from opentrons import protocol_api",
    "",
    "metadata = {",
    `    "protocolName": ${JSON.stringify(name)},`,
    `    "author": ${JSON.stringify(clean(input.author) || "Obsidian MolBio")},`,
    `    "description": ${JSON.stringify(clean(input.description) || `Review-only export for ${plate.title}.`)},`,
    "    \"apiLevel\": \"2.20\"",
    "}",
    "",
    "def run(protocol: protocol_api.ProtocolContext):",
    `    plate = protocol.load_labware(${JSON.stringify(labwareName)}, "1")`,
    "    protocol.comment(\"MolBio generated this as an export for review; verify labware, volumes, and pipettes before execution.\")",
    `    protocol.comment(${JSON.stringify(`Plate ${plate.id}: ${wells.length} planned wells`)})`,
  ];
  for (const well of wells) {
    lines.push(`    protocol.comment(${JSON.stringify(`${well.well}: ${well.sampleId ?? well.inventoryId ?? well.constructPath ?? "planned sample"}`)})`);
  }
  return {
    pathHint: `${safeSegment(plate.id)}.opentrons.py`,
    mediaType: "text/x-python",
    content: `${lines.join("\n")}\n`,
    warnings: ["Review-only export: labware, deck positions, pipettes, and volumes must be confirmed in Opentrons before execution."],
  };
}

export function buildLabopProtocolExport(input: LabopExportInput): ProtocolExportResult {
  if (!input || typeof input !== "object") throw new Error("LabOP export input is required");
  const plate = requirePlate(input.plate, "LabOP");
  const namespace = normalizeNamespace(input.namespace);
  const displayId = safeDisplayId(plate.id);
  const id = `${namespace}${/[\/#]$/.test(namespace) ? "" : "/"}${displayId}`;
  const json = {
    "@context": {
      "labop": "http://bioprotocols.org/labop#",
      "sbol": "http://sbols.org/v3#",
      "molbio": "https://obsidian-molbio.local/vocab#",
      "displayId": "sbol:displayId",
      "name": "sbol:name",
      "description": "sbol:description",
      "plateFormat": "molbio:plateFormat",
      "plannedWell": { "@id": "molbio:plannedWell", "@container": "@set" },
      "well": "molbio:well",
      "sample": "molbio:sample",
      "status": "molbio:status",
    },
    "@id": id,
    "@type": "labop:Protocol",
    "displayId": displayId,
    "name": clean(input.protocolName) || `${plate.title} setup`,
    "description": `MolBio review export for ${plate.title}.`,
    "plateFormat": plate.format,
    "plannedWell": plate.wells.map((well, index) => ({
      "@id": `${id}/planned_well_${index + 1}`,
      "@type": "molbio:PlannedWell",
      "well": well.well,
      "sample": well.sampleId ?? well.inventoryId ?? well.constructPath ?? well.barcode ?? "planned sample",
      "status": well.status,
    })),
  };
  return {
    pathHint: `${safeSegment(plate.id)}.labop.jsonld`,
    mediaType: "application/ld+json",
    content: JSON.stringify(json, null, 2),
    warnings: [
      "Review-only LabOP shell: planned wells are MolBio annotations, not executable LabOP steps; add materials, amounts, and control/data flow before execution.",
    ],
  };
}

function requirePlate(value: unknown, label: string): PlateMap {
  if (!value || typeof value !== "object") throw new Error(`${label} export requires a plate map`);
  const plate = value as Partial<PlateMap>;
  if (!clean(plate.id)) throw new Error(`${label} export requires a plate id`);
  if (!clean(plate.title)) throw new Error(`${label} export requires a plate title`);
  if (plate.format !== "96" && plate.format !== "384") {
    throw new Error(`${label} export supports only 96- or 384-well plates`);
  }
  if (!Array.isArray(plate.wells)) throw new Error(`${label} export requires a wells array`);
  return plate as PlateMap;
}

function normalizeNamespace(value: unknown): string {
  const namespace = clean(value) || "https://obsidian-molbio.local/labop/";
  try {
    new URL(namespace);
  } catch {
    throw new Error("LabOP namespace must be an absolute IRI");
  }
  return namespace;
}

function safeDisplayId(value: string): string {
  return clean(value).replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "molbio_protocol";
}

function safeSegment(value: string): string {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "molbio-protocol";
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
