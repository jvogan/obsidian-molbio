import { MULTIPART_OMISSION } from "../plasmid/multipart-guard";
import type { Feature, Plasmid } from "../plasmid/types";
import { sanitizeFolderPath, sanitizeVaultSegment } from "../vault-names";

export type ExportArtifactKind =
  | "genbank"
  | "map-png"
  | "map-svg"
  | "feature-table";

export type ExportWarningSeverity = "info" | "warning" | "error";

export type ExportWarningCode =
  | "empty-feature-table"
  | "empty-feature-table-columns"
  | "extension-added"
  | "feature-out-of-range"
  | "folder-sanitized"
  | "genbank-features-disabled"
  | "genbank-locus-fallback"
  | "genbank-sequence-disabled"
  | "invalid-plasmid-length"
  | "large-map-export"
  | "linear-origin-wrap"
  | "multipart-omitted"
  | "missing-sequence"
  | "path-collision"
  | "path-sanitized"
  | "path-traversal-removed"
  | "sequence-length-mismatch";

export interface ExportWarning {
  code: ExportWarningCode;
  severity: ExportWarningSeverity;
  message: string;
  target?: string;
}

export type GenBankExportExtension = "gb" | "gbk";

export interface GenBankExportOptionModel {
  extension: GenBankExportExtension;
  includeFeatures: boolean;
  includeSequence: boolean;
  lineWidth: number;
  accession?: string;
  comment?: string;
  definition?: string;
  locusName?: string;
  fileName?: string;
  folder?: string;
}

export type MapExportFormat = "png" | "svg";
export type MapExportBackground = "theme" | "white" | "dark" | "transparent";

export interface MapExportOptionModel {
  format: MapExportFormat;
  background: MapExportBackground;
  includeFeatureLabels: boolean;
  includeRestrictionLabels: boolean;
  includePrimers: boolean;
  scale: number;
  width: number;
  height: number;
  fileName?: string;
  folder?: string;
}

export type FeatureTableDialect = "molbio" | "genbank" | "spreadsheet" | "tab-table";
export type FeatureTableDelimiter = "," | "\t";
export type FeatureTableLineEnding = "\n" | "\r\n";
export type FeatureTableStrandStyle = "symbols" | "signed" | "words";

export type FeatureTableColumnId =
  | "color"
  | "direction"
  | "end"
  | "id"
  | "length"
  | "location"
  | "name"
  | "notes"
  | "start"
  | "strand"
  | "type";

export interface FeatureTableColumnOption {
  id: FeatureTableColumnId;
  label: string;
  description: string;
}

export interface FeatureTableDialectOption {
  id: FeatureTableDialect;
  label: string;
  delimiter: FeatureTableDelimiter;
  lineEnding: FeatureTableLineEnding;
  strandStyle: FeatureTableStrandStyle;
  columns: FeatureTableColumnId[];
}

export interface FeatureTableExportOptionModel {
  dialect: FeatureTableDialect;
  delimiter: FeatureTableDelimiter;
  includeHeader: boolean;
  lineEnding: FeatureTableLineEnding;
  strandStyle: FeatureTableStrandStyle;
  columns: FeatureTableColumnId[];
  fileName?: string;
  folder?: string;
}

export interface ResolveVaultRelativeExportPathOptions {
  fileName?: string;
  folder?: string;
  fallbackStem: string;
  extension: string | readonly string[];
  existingPaths?: Iterable<string>;
  caseSensitive?: boolean;
  maxStemLength?: number;
}

export interface CollisionSuffixOptions {
  existingPaths?: Iterable<string>;
  caseSensitive?: boolean;
  startAt?: number;
  maxAttempts?: number;
}

export interface CollisionSuffixResolution {
  path: string;
  collided: boolean;
  suffix?: number;
  attempts: number;
}

export interface VaultRelativeExportPathResolution {
  path: string;
  desiredPath: string;
  fileName: string;
  folder: string;
  stem: string;
  extension: string;
  collisionSuffix?: number;
  warnings: ExportWarning[];
}

export interface CollectExportWarningsInput {
  kind: ExportArtifactKind;
  plasmid?: Pick<Plasmid, "name" | "length" | "topology" | "features" | "sequence" | "multipart" | "genbank">;
  path?: VaultRelativeExportPathResolution;
  genBank?: GenBankExportOptionModel;
  map?: MapExportOptionModel;
  featureTable?: FeatureTableExportOptionModel;
}

export const DEFAULT_GENBANK_EXPORT_OPTIONS: Readonly<GenBankExportOptionModel> = Object.freeze({
  extension: "gb",
  includeFeatures: true,
  includeSequence: true,
  lineWidth: 60,
});

export const DEFAULT_MAP_EXPORT_OPTIONS: Readonly<MapExportOptionModel> = Object.freeze({
  format: "png",
  // A white background is the share-friendly default: a "theme" background
  // bakes the active Obsidian appearance into the file, so dark-mode exports
  // open as a black square in a light-mode reader. Users can still opt into
  // the theme background in the export modal's Background dropdown.
  background: "white",
  includeFeatureLabels: true,
  includeRestrictionLabels: true,
  includePrimers: true,
  scale: 2,
  width: 1200,
  height: 1200,
});

export const FEATURE_TABLE_COLUMN_OPTIONS: readonly FeatureTableColumnOption[] = Object.freeze([
  { id: "name", label: "Name", description: "Feature display name." },
  { id: "type", label: "Type", description: "Canonical feature type." },
  { id: "start", label: "Start", description: "1-based inclusive start coordinate." },
  { id: "end", label: "End", description: "1-based inclusive end coordinate." },
  { id: "length", label: "Length", description: "Inclusive feature length in base pairs." },
  { id: "strand", label: "Strand", description: "Feature strand using the selected strand style." },
  { id: "color", label: "Color", description: "Explicit feature color or type color token." },
  { id: "notes", label: "Notes", description: "Feature notes or imported qualifier text." },
  { id: "id", label: "ID", description: "Stable feature identifier when present." },
  { id: "location", label: "Location", description: "GenBank-style coordinate expression." },
  { id: "direction", label: "Direction", description: "Strand written as a direction word." },
]);

export const FEATURE_TABLE_DIALECT_OPTIONS: readonly FeatureTableDialectOption[] = Object.freeze([
  {
    id: "molbio",
    label: "MolBio CSV",
    delimiter: ",",
    lineEnding: "\r\n",
    strandStyle: "symbols",
    columns: ["name", "type", "start", "end", "length", "strand", "color"],
  },
  {
    id: "genbank",
    label: "GenBank-like table",
    delimiter: ",",
    lineEnding: "\r\n",
    strandStyle: "symbols",
    columns: ["type", "location", "name", "notes"],
  },
  {
    id: "spreadsheet",
    label: "Spreadsheet CSV (signed strand)",
    delimiter: ",",
    lineEnding: "\r\n",
    strandStyle: "signed",
    columns: ["name", "type", "start", "end", "strand", "color", "notes"],
  },
  {
    id: "tab-table",
    label: "Tab-separated table",
    delimiter: "\t",
    lineEnding: "\n",
    strandStyle: "words",
    columns: ["name", "type", "start", "end", "direction", "notes"],
  },
]);

const DEFAULT_FILE_STEM_MAX = 64;
const DEFAULT_COLLISION_MAX = 10_000;
const DEFAULT_EXPORT_FOLDER = "MolBio Exports";
const MAX_MAP_PIXELS_BEFORE_WARNING = 16_000_000;

const FEATURE_TABLE_COLUMN_SET = new Set<FeatureTableColumnId>(
  FEATURE_TABLE_COLUMN_OPTIONS.map((column) => column.id),
);

export function defaultGenBankExportOptions(
  plasmidName = "plasmid",
  options: Partial<GenBankExportOptionModel> = {},
): GenBankExportOptionModel {
  const extension = options.extension === "gbk" ? "gbk" : DEFAULT_GENBANK_EXPORT_OPTIONS.extension;
  return normalizeGenBankExportOptions({
    fileName: options.fileName ?? `${safeExportStem(plasmidName, "plasmid")}.${extension}`,
    ...options,
  });
}

export function sourceFolderExportFilename(sourcePath: string, fileName: string): string {
  const slash = sourcePath.lastIndexOf("/");
  return slash > 0 ? `${sourcePath.slice(0, slash)}/${fileName}` : fileName;
}

export function normalizeGenBankExportOptions(
  options: Partial<GenBankExportOptionModel> = {},
): GenBankExportOptionModel {
  const extension = options.extension === "gbk" ? "gbk" : "gb";
  return {
    extension,
    includeFeatures: options.includeFeatures ?? DEFAULT_GENBANK_EXPORT_OPTIONS.includeFeatures,
    includeSequence: options.includeSequence ?? DEFAULT_GENBANK_EXPORT_OPTIONS.includeSequence,
    lineWidth: clampInteger(options.lineWidth, 20, 120, DEFAULT_GENBANK_EXPORT_OPTIONS.lineWidth),
    accession: nonEmptyTrimmed(options.accession),
    comment: nonEmptyTrimmed(options.comment),
    definition: nonEmptyTrimmed(options.definition),
    locusName: nonEmptyTrimmed(options.locusName),
    fileName: nonEmptyTrimmed(options.fileName),
    folder: cleanOptionalFolder(options.folder),
  };
}

export function defaultMapExportOptions(
  plasmidName = "plasmid",
  format: MapExportFormat = "png",
  options: Partial<MapExportOptionModel> = {},
): MapExportOptionModel {
  const resolvedFormat = options.format ?? format;
  const extension = resolvedFormat === "svg" ? "svg" : "png";
  return normalizeMapExportOptions({
    format: resolvedFormat,
    fileName: options.fileName ?? `${safeExportStem(`${plasmidName}-map`, "plasmid-map")}.${extension}`,
    ...options,
  });
}

export function normalizeMapExportOptions(
  options: Partial<MapExportOptionModel> = {},
): MapExportOptionModel {
  const format: MapExportFormat = options.format === "svg" ? "svg" : "png";
  return {
    format,
    background: isMapBackground(options.background) ? options.background : DEFAULT_MAP_EXPORT_OPTIONS.background,
    includeFeatureLabels: options.includeFeatureLabels ?? DEFAULT_MAP_EXPORT_OPTIONS.includeFeatureLabels,
    includeRestrictionLabels: options.includeRestrictionLabels ?? DEFAULT_MAP_EXPORT_OPTIONS.includeRestrictionLabels,
    includePrimers: options.includePrimers ?? DEFAULT_MAP_EXPORT_OPTIONS.includePrimers,
    scale: clampNumber(options.scale, 0.25, 8, format === "png" ? DEFAULT_MAP_EXPORT_OPTIONS.scale : 1),
    width: clampInteger(options.width, 64, 8192, DEFAULT_MAP_EXPORT_OPTIONS.width),
    height: clampInteger(options.height, 64, 8192, DEFAULT_MAP_EXPORT_OPTIONS.height),
    fileName: nonEmptyTrimmed(options.fileName),
    folder: cleanOptionalFolder(options.folder),
  };
}

export function defaultFeatureTableExportOptions(
  dialect: FeatureTableDialect = "molbio",
  options: Partial<FeatureTableExportOptionModel> = {},
): FeatureTableExportOptionModel {
  return normalizeFeatureTableExportOptions({ dialect, ...options });
}

export function normalizeFeatureTableExportOptions(
  options: Partial<FeatureTableExportOptionModel> = {},
): FeatureTableExportOptionModel {
  const dialect = findFeatureTableDialect(options.dialect) ?? defaultFeatureTableDialectOption();
  const columns = normalizeFeatureTableColumns(options.columns, dialect.columns);
  return {
    dialect: dialect.id,
    delimiter: options.delimiter === "\t" ? "\t" : dialect.delimiter,
    includeHeader: options.includeHeader ?? true,
    lineEnding: options.lineEnding === "\n" ? "\n" : dialect.lineEnding,
    strandStyle: isStrandStyle(options.strandStyle) ? options.strandStyle : dialect.strandStyle,
    columns,
    fileName: nonEmptyTrimmed(options.fileName),
    folder: cleanOptionalFolder(options.folder),
  };
}

export function resolveVaultRelativeExportPath(
  options: ResolveVaultRelativeExportPathOptions,
): VaultRelativeExportPathResolution {
  const allowedExtensions = normalizeAllowedExtensions(options.extension);
  const defaultExtension = allowedExtensions[0] ?? "txt";
  const warnings: ExportWarning[] = [];
  const fallbackStem = safeExportStem(options.fallbackStem, "molbio-export", options.maxStemLength);
  const rawFileName = nonEmptyTrimmed(options.fileName) ?? `${fallbackStem}.${defaultExtension}`;
  const rawFolder = nonEmptyTrimmed(options.folder);
  const rawPath = joinVaultPathParts(rawFolder, rawFileName);
  const rawSegments = normalizeVaultSlashes(rawPath).split("/");
  const keptSegments: string[] = [];
  let removedTraversal = false;

  for (const rawSegment of rawSegments) {
    const segment = rawSegment.trim();
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      removedTraversal = true;
      continue;
    }
    keptSegments.push(segment);
  }

  if (removedTraversal) {
    warnings.push(exportWarning(
      "path-traversal-removed",
      "Parent-directory segments were removed from the export path.",
      "warning",
      rawPath,
    ));
  }

  const inputFileSegment = keptSegments.pop() ?? `${fallbackStem}.${defaultExtension}`;
  const folder = keptSegments.length ? sanitizeFolderPath(keptSegments.join("/")) : "";
  const folderRaw = keptSegments.join("/");
  if (folder !== folderRaw) {
    warnings.push(exportWarning(
      "folder-sanitized",
      "Unsafe folder characters were replaced in the export path.",
      "info",
      folder || DEFAULT_EXPORT_FOLDER,
    ));
  }

  const split = splitFileNameAndExtension(inputFileSegment, allowedExtensions, defaultExtension);
  const stem = safeExportStem(split.stem, fallbackStem, options.maxStemLength);
  const fileName = `${stem}.${split.extension}`;
  if (split.extensionAdded) {
    warnings.push(exportWarning(
      "extension-added",
      `Export filename was given the .${split.extension} extension.`,
      "info",
      inputFileSegment,
    ));
  }
  if (stem !== split.stem.trim()) {
    warnings.push(exportWarning(
      "path-sanitized",
      "Unsafe filename characters were replaced in the export path.",
      "info",
      inputFileSegment,
    ));
  }

  const desiredPath = joinVaultPathParts(folder, fileName);
  const collision = resolveCollisionSuffix(desiredPath, options.existingPaths, {
    caseSensitive: options.caseSensitive,
  });
  if (collision.collided) {
    warnings.push(exportWarning(
      "path-collision",
      `Export path already exists; using ${collision.path}.`,
      "info",
      desiredPath,
    ));
  }

  return {
    path: collision.path,
    desiredPath,
    fileName: baseName(collision.path),
    folder: folderName(collision.path),
    stem,
    extension: split.extension,
    collisionSuffix: collision.suffix,
    warnings,
  };
}

export function resolveCollisionSuffix(
  desiredPath: string,
  existingPaths?: Iterable<string>,
  options: Omit<CollisionSuffixOptions, "existingPaths"> = {},
): CollisionSuffixResolution {
  const lookup = existingPathLookup(existingPaths, options.caseSensitive ?? true);
  const normalizedDesired = normalizeVaultPathForLookup(desiredPath, options.caseSensitive ?? true);
  if (!lookup.has(normalizedDesired)) {
    return { path: normalizeVaultRelativePath(desiredPath), collided: false, attempts: 0 };
  }

  const startAt = Math.max(2, Math.floor(options.startAt ?? 2));
  const maxAttempts = Math.max(startAt, Math.floor(options.maxAttempts ?? DEFAULT_COLLISION_MAX));
  for (let suffix = startAt; suffix < maxAttempts; suffix++) {
    const candidate = appendCollisionSuffix(desiredPath, suffix);
    if (!lookup.has(normalizeVaultPathForLookup(candidate, options.caseSensitive ?? true))) {
      return { path: normalizeVaultRelativePath(candidate), collided: true, suffix, attempts: suffix - startAt + 1 };
    }
  }
  throw new Error(`Unable to find an unused export path for ${desiredPath}`);
}

export function appendCollisionSuffix(vaultPath: string, suffix: number): string {
  const cleanPath = normalizeVaultRelativePath(vaultPath);
  const slash = cleanPath.lastIndexOf("/");
  const folder = slash >= 0 ? cleanPath.slice(0, slash + 1) : "";
  const name = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${folder}${name}-${suffix}`;
  return `${folder}${name.slice(0, dot)}-${suffix}${name.slice(dot)}`;
}

export function collectExportWarnings(input: CollectExportWarningsInput): ExportWarning[] {
  const warnings = [...(input.path?.warnings ?? [])];
  const plasmid = input.plasmid;

  if (plasmid) {
    if (!Number.isFinite(plasmid.length) || plasmid.length < 1) {
      warnings.push(exportWarning(
        "invalid-plasmid-length",
        "Plasmid length must be at least 1 bp before export.",
        "error",
        plasmid.name,
      ));
    }
    for (const feature of plasmid.features) {
      warnings.push(...featureCoordinateWarnings(feature, plasmid));
    }
  }

  if (input.kind === "genbank") {
    const options = input.genBank ?? DEFAULT_GENBANK_EXPORT_OPTIONS;
    if (options.includeSequence && !plasmid?.sequence) {
      warnings.push(exportWarning(
        "missing-sequence",
        "GenBank export will not include an ORIGIN sequence because this plasmid has no stored sequence.",
        "warning",
        plasmid?.name,
      ));
    }
    if (options.includeSequence === false) {
      warnings.push(exportWarning(
        "genbank-sequence-disabled",
        "GenBank export is configured to omit sequence data.",
        "info",
        plasmid?.name,
      ));
    }
    if (options.includeFeatures === false) {
      warnings.push(exportWarning(
        "genbank-features-disabled",
        "GenBank export is configured to omit feature annotations.",
        "info",
        plasmid?.name,
      ));
    }
    if (plasmid?.sequence && plasmid.sequence.length !== plasmid.length) {
      warnings.push(exportWarning(
        "sequence-length-mismatch",
        `Stored sequence length (${plasmid.sequence.length} bp) does not match plasmid length (${plasmid.length} bp).`,
        "error",
        plasmid.name,
      ));
    }
    const locusName = options.locusName ?? plasmid?.genbank?.locus ?? plasmid?.name ?? "";
    // LOCUS uses an accession or a name cut to the sixteen-character field.
    if (locusName.length > 16) {
      warnings.push(exportWarning(
        "genbank-locus-fallback",
        "GenBank LOCUS names longer than 16 characters use the accession or are cut to 16; DEFINITION keeps the full name.",
        "warning",
        locusName,
      ));
    }
  }

  if (input.kind === "feature-table") {
    if (plasmid?.multipart?.features.length) warnings.push(exportWarning("multipart-omitted", MULTIPART_OMISSION, "info", plasmid.name));
    if ((plasmid?.features.length ?? 0) === 0) {
      warnings.push(exportWarning(
        "empty-feature-table",
        "Feature table export has no feature rows.",
        "info",
        plasmid?.name,
      ));
    }
    if ((input.featureTable?.columns.length ?? 0) === 0) {
      warnings.push(exportWarning(
        "empty-feature-table-columns",
        "Feature table export must include at least one column.",
        "error",
        plasmid?.name,
      ));
    }
  }

  if (input.kind === "map-png" || input.kind === "map-svg") {
    const map = input.map ?? DEFAULT_MAP_EXPORT_OPTIONS;
    const pixels = map.width * map.height * map.scale * map.scale;
    if (pixels > MAX_MAP_PIXELS_BEFORE_WARNING) {
      warnings.push(exportWarning(
        "large-map-export",
        "Map export is large enough to be slow or memory-intensive.",
        "warning",
        `${map.width}x${map.height}@${map.scale}x`,
      ));
    }
  }

  return dedupeWarnings(warnings);
}

export function exportWarning(
  code: ExportWarningCode,
  message: string,
  severity: ExportWarningSeverity = "warning",
  target?: string,
): ExportWarning {
  return target ? { code, severity, message, target } : { code, severity, message };
}

function featureCoordinateWarnings(
  feature: Feature,
  plasmid: Pick<Plasmid, "length" | "topology">,
): ExportWarning[] {
  const warnings: ExportWarning[] = [];
  const target = feature.name || `${feature.start}..${feature.end}`;
  if (
    !Number.isFinite(feature.start) ||
    !Number.isFinite(feature.end) ||
    feature.start < 1 ||
    feature.end < 1 ||
    feature.start > plasmid.length ||
    feature.end > plasmid.length
  ) {
    warnings.push(exportWarning(
      "feature-out-of-range",
      `Feature ${target} has coordinates outside the plasmid length.`,
      "error",
      target,
    ));
  }
  if (plasmid.topology === "linear" && feature.end < feature.start) {
    warnings.push(exportWarning(
      "linear-origin-wrap",
      `Feature ${target} wraps across the origin on a linear plasmid.`,
      "warning",
      target,
    ));
  }
  return warnings;
}

function normalizeFeatureTableColumns(
  columns: readonly FeatureTableColumnId[] | undefined,
  fallback: readonly FeatureTableColumnId[],
): FeatureTableColumnId[] {
  const source = columns && columns.length > 0 ? columns : fallback;
  const result: FeatureTableColumnId[] = [];
  for (const column of source) {
    if (FEATURE_TABLE_COLUMN_SET.has(column) && !result.includes(column)) result.push(column);
  }
  return result;
}

function findFeatureTableDialect(dialect: FeatureTableDialect | undefined): FeatureTableDialectOption | undefined {
  return FEATURE_TABLE_DIALECT_OPTIONS.find((entry) => entry.id === dialect);
}

function defaultFeatureTableDialectOption(): FeatureTableDialectOption {
  const dialect = findFeatureTableDialect("molbio");
  if (!dialect) throw new Error("MolBio feature-table dialect is not configured.");
  return dialect;
}

function isMapBackground(value: unknown): value is MapExportBackground {
  return value === "theme" || value === "white" || value === "dark" || value === "transparent";
}

function isStrandStyle(value: unknown): value is FeatureTableStrandStyle {
  return value === "symbols" || value === "signed" || value === "words";
}

function splitFileNameAndExtension(
  fileName: string,
  allowedExtensions: readonly string[],
  defaultExtension: string,
): { stem: string; extension: string; extensionAdded: boolean } {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot > 0) {
    const rawExtension = trimmed.slice(dot + 1).toLowerCase();
    if (allowedExtensions.includes(rawExtension)) {
      return { stem: trimmed.slice(0, dot), extension: rawExtension, extensionAdded: false };
    }
  }
  return { stem: trimmed, extension: defaultExtension, extensionAdded: true };
}

function normalizeAllowedExtensions(extension: string | readonly string[]): string[] {
  const values = Array.isArray(extension) ? extension : [extension];
  const normalized = values
    .map((value) => value.replace(/^\.+/, "").trim().toLowerCase())
    .filter(Boolean);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : ["txt"];
}

function safeExportStem(raw: string, fallback: string, maxLength = DEFAULT_FILE_STEM_MAX): string {
  return sanitizeVaultSegment(raw, sanitizeVaultSegment(fallback, "molbio-export", maxLength), maxLength);
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function cleanOptionalFolder(value: string | undefined): string | undefined {
  const trimmed = nonEmptyTrimmed(value);
  if (!trimmed) return undefined;
  return normalizeVaultRelativePath(trimmed);
}

function normalizeVaultRelativePath(value: string): string {
  return normalizeVaultSlashes(value)
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== ".")
    .filter((segment) => segment !== "..")
    .join("/");
}

function normalizeVaultSlashes(value: string): string {
  return String(value ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function normalizeVaultPathForLookup(value: string, caseSensitive: boolean): string {
  const normalized = normalizeVaultRelativePath(value);
  return caseSensitive ? normalized : normalized.toLowerCase();
}

function existingPathLookup(existingPaths: Iterable<string> | undefined, caseSensitive: boolean): Set<string> {
  const lookup = new Set<string>();
  for (const path of existingPaths ?? []) {
    lookup.add(normalizeVaultPathForLookup(path, caseSensitive));
  }
  return lookup;
}

function joinVaultPathParts(folder: string | undefined, fileName: string): string {
  const cleanFolder = folder ? normalizeVaultSlashes(folder).replace(/\/+$/g, "") : "";
  const cleanFile = normalizeVaultSlashes(fileName).replace(/^\/+/g, "");
  return cleanFolder ? `${cleanFolder}/${cleanFile}` : cleanFile;
}

function baseName(vaultPath: string): string {
  const slash = vaultPath.lastIndexOf("/");
  return slash >= 0 ? vaultPath.slice(slash + 1) : vaultPath;
}

function folderName(vaultPath: string): string {
  const slash = vaultPath.lastIndexOf("/");
  return slash > 0 ? vaultPath.slice(0, slash) : "";
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampNumber(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function dedupeWarnings(warnings: readonly ExportWarning[]): ExportWarning[] {
  const seen = new Set<string>();
  const result: ExportWarning[] = [];
  for (const warning of warnings) {
    const key = `${warning.code}\n${warning.severity}\n${warning.target ?? ""}\n${warning.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(warning);
  }
  return result;
}
