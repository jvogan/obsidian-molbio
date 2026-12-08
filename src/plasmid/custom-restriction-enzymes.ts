import {
  ALL_ENZYMES,
  createRestrictionEnzyme,
  findEnzyme,
  type Enzyme,
  type TypeIIsMetadata,
} from "./restrict";

export interface CustomRestrictionEnzymeDefinition {
  name: string;
  recognition: string;
  overhang: number;
  /** Ordinary-enzyme nick boundaries from the recognition motif start. */
  topCutOffset?: number;
  bottomCutOffset?: number;
  typeIIs?: TypeIIsMetadata;
}

export type CustomRestrictionEnzymeDefinitionResult =
  | { ok: true; definition: CustomRestrictionEnzymeDefinition }
  | { ok: false; message: string };

export interface RejectedCustomRestrictionEnzymeDefinition {
  definition: unknown;
  message: string;
}

export interface CustomRestrictionEnzymeInspection {
  definitions: CustomRestrictionEnzymeDefinition[];
  rejected: RejectedCustomRestrictionEnzymeDefinition[];
}

export type RestrictionEnzymeNameResolver = (name: string) => Enzyme | null;

const CUSTOM_ENZYME_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
const RECOGNITION_RE = /^[ACGTRYSWKMBDHVN]+$/;
const BUILT_IN_ENZYME_NAMES = new Set(ALL_ENZYMES.map((enzyme) => enzyme.name.toLowerCase()));

export function normalizeCustomRestrictionEnzymeDefinition(
  raw: unknown,
  existingNames: ReadonlySet<string> = BUILT_IN_ENZYME_NAMES,
): CustomRestrictionEnzymeDefinitionResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Custom enzyme definition must be an object." };
  }
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name) return { ok: false, message: '"name" must be a non-empty custom enzyme name.' };
  if (!CUSTOM_ENZYME_NAME_RE.test(name)) {
    return { ok: false, message: '"name" must start with a letter and contain only letters, numbers, dots, underscores, or hyphens.' };
  }
  if (existingNames.has(name.toLowerCase())) {
    return { ok: false, message: `Custom enzyme "${name}" conflicts with an existing enzyme name.` };
  }

  const recognition = normalizeRecognition(record.recognition);
  if (!recognition) {
    return { ok: false, message: '"recognition" must be a 2-32 bp IUPAC DNA sequence.' };
  }

  const overhang = normalizeInteger(record.overhang);
  if (overhang === null || overhang < -12 || overhang > 12) {
    return { ok: false, message: '"overhang" must be an integer from -12 to 12; positive is 5\' sticky, negative is 3\' sticky, and 0 is blunt.' };
  }

  const typeIIsResult = normalizeCustomTypeIIs(record.typeIIs);
  if (!typeIIsResult.ok) return typeIIsResult;
  const ordinaryGeometry = typeIIsResult.typeIIs
    ? { ok: true as const, geometry: undefined }
    : normalizeOrdinaryCutGeometry(record, recognition, overhang);
  if (!ordinaryGeometry.ok) return ordinaryGeometry;
  const canonicalOverhang = typeIIsResult.typeIIs
    ? typeIIsResult.typeIIs.overhangSide === "3prime"
      ? -typeIIsResult.typeIIs.overhangLength
      : typeIIsResult.typeIIs.overhangLength
    : overhang;

  return {
    ok: true,
    definition: {
      name,
      recognition,
      overhang: canonicalOverhang,
      ...(ordinaryGeometry.geometry ?? {}),
      ...(typeIIsResult.typeIIs ? { typeIIs: typeIIsResult.typeIIs } : {}),
    },
  };
}

export function sanitizeCustomRestrictionEnzymes(
  rawDefinitions: readonly unknown[] | undefined | null,
): CustomRestrictionEnzymeDefinition[] {
  return inspectCustomRestrictionEnzymes(rawDefinitions).definitions;
}

/**
 * Validate persisted definitions without discarding the rejected source data.
 * Callers that own persistence can retain `rejected` for user review while all
 * scientific operations consume only the normalized `definitions` array.
 */
export function inspectCustomRestrictionEnzymes(
  rawDefinitions: readonly unknown[] | undefined | null,
): CustomRestrictionEnzymeInspection {
  if (!Array.isArray(rawDefinitions)) return { definitions: [], rejected: [] };
  const definitions: CustomRestrictionEnzymeDefinition[] = [];
  const rejected: RejectedCustomRestrictionEnzymeDefinition[] = [];
  const names = new Set(BUILT_IN_ENZYME_NAMES);
  for (const raw of rawDefinitions) {
    const normalized = normalizeCustomRestrictionEnzymeDefinition(raw, names);
    if (!normalized.ok) {
      rejected.push({ definition: raw, message: normalized.message });
      continue;
    }
    definitions.push(normalized.definition);
    names.add(normalized.definition.name.toLowerCase());
  }
  return { definitions, rejected };
}

export function customRestrictionDefinitionToEnzyme(definition: CustomRestrictionEnzymeDefinition): Enzyme {
  if (!definition.typeIIs
    && (definition.topCutOffset == null || definition.bottomCutOffset == null)) {
    throw new Error(
      `Ordinary custom enzyme "${definition.name}" is missing explicit top/bottom cut offsets.`,
    );
  }
  return createRestrictionEnzyme(
    definition.name,
    definition.recognition,
    definition.overhang,
    definition.typeIIs,
    undefined,
    definition.typeIIs
      ? undefined
      : {
          topCutOffset: definition.topCutOffset!,
          bottomCutOffset: definition.bottomCutOffset!,
        },
  );
}

export function customRestrictionDefinitionsToEnzymes(
  definitions: readonly CustomRestrictionEnzymeDefinition[],
): Enzyme[] {
  return definitions.map((definition) => customRestrictionDefinitionToEnzyme(definition));
}

export function mergeRestrictionEnzymes(
  builtIns: readonly Enzyme[],
  customDefinitions: readonly CustomRestrictionEnzymeDefinition[],
): Enzyme[] {
  const byName = new Map<string, Enzyme>();
  for (const enzyme of builtIns) byName.set(enzyme.name.toLowerCase(), enzyme);
  for (const enzyme of customRestrictionDefinitionsToEnzymes(customDefinitions)) {
    if (!byName.has(enzyme.name.toLowerCase())) byName.set(enzyme.name.toLowerCase(), enzyme);
  }
  return [...byName.values()];
}

export function restrictionEnzymeNameResolver(
  customDefinitions: readonly CustomRestrictionEnzymeDefinition[] = [],
): RestrictionEnzymeNameResolver {
  const customByName = new Map(
    customRestrictionDefinitionsToEnzymes(customDefinitions).map((enzyme) => [enzyme.name.toLowerCase(), enzyme] as const),
  );
  return (name: string) => customByName.get(name.trim().toLowerCase()) ?? findEnzyme(name.trim());
}

export function findRestrictionEnzyme(
  name: string,
  customDefinitions: readonly CustomRestrictionEnzymeDefinition[] = [],
): Enzyme | null {
  return restrictionEnzymeNameResolver(customDefinitions)(name);
}

function normalizeRecognition(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const recognition = raw.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  if (recognition.length < 2 || recognition.length > 32) return null;
  if (!RECOGNITION_RE.test(recognition)) return null;
  return recognition;
}

function normalizeInteger(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isInteger(value)) return null;
  return value;
}

function normalizeOrdinaryCutGeometry(
  record: Record<string, unknown>,
  recognition: string,
  overhang: number,
): { ok: true; geometry: { topCutOffset: number; bottomCutOffset: number } }
  | { ok: false; message: string } {
  const explicitTop = normalizeInteger(record.topCutOffset);
  const explicitBottom = normalizeInteger(record.bottomCutOffset);
  if ((explicitTop === null) !== (explicitBottom === null)) {
    return { ok: false, message: '"topCutOffset" and "bottomCutOffset" must be provided together.' };
  }
  if (explicitTop === null || explicitBottom === null) {
    return {
      ok: false,
      message:
        'Ordinary custom enzymes require explicit "topCutOffset" and "bottomCutOffset" boundaries from the recognition motif start.',
    };
  }

  const topCutOffset = explicitTop;
  const bottomCutOffset = explicitBottom;

  if (topCutOffset < 0 || topCutOffset > recognition.length
    || bottomCutOffset < 0 || bottomCutOffset > recognition.length) {
    return { ok: false, message: 'Ordinary-enzyme cut offsets must be integer boundaries from 0 through the recognition length.' };
  }
  if (bottomCutOffset - topCutOffset !== overhang) {
    return { ok: false, message: 'Ordinary-enzyme top/bottom cut offsets must match the signed overhang.' };
  }
  return { ok: true, geometry: { topCutOffset, bottomCutOffset } };
}

function normalizeCustomTypeIIs(raw: unknown): { ok: true; typeIIs?: TypeIIsMetadata } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === false) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: '"typeIIs" must be an object when provided.' };
  }
  const record = raw as Record<string, unknown>;
  const overhangLength = normalizeInteger(record.overhangLength);
  if (overhangLength === null || overhangLength < 1 || overhangLength > 12) {
    return { ok: false, message: '"typeIIs.overhangLength" must be an integer from 1 to 12.' };
  }
  const overhangSide = record.overhangSide;
  if (overhangSide !== "5prime" && overhangSide !== "3prime") {
    return { ok: false, message: '"typeIIs.overhangSide" must be "5prime" or "3prime".' };
  }
  const legacyCutOffset = normalizeInteger(record.cutOffset);
  const explicitTopCutOffset = normalizeInteger(record.topCutOffset);
  const explicitBottomCutOffset = normalizeInteger(record.bottomCutOffset);
  const hasExplicitTop = explicitTopCutOffset !== null;
  const hasExplicitBottom = explicitBottomCutOffset !== null;
  if (hasExplicitTop !== hasExplicitBottom) {
    return { ok: false, message: '"typeIIs.topCutOffset" and "typeIIs.bottomCutOffset" must be provided together.' };
  }
  let topCutOffset: number;
  let bottomCutOffset: number;
  if (hasExplicitTop && hasExplicitBottom) {
    topCutOffset = explicitTopCutOffset;
    bottomCutOffset = explicitBottomCutOffset;
    if (legacyCutOffset !== null && legacyCutOffset !== topCutOffset) {
      return { ok: false, message: '"typeIIs.cutOffset" must match "typeIIs.topCutOffset" when both are provided.' };
    }
  } else {
    if (legacyCutOffset === null) {
      return { ok: false, message: '"typeIIs.cutOffset" or both explicit top/bottom cut offsets are required.' };
    }
    topCutOffset = legacyCutOffset;
    bottomCutOffset = overhangSide === "5prime"
      ? topCutOffset + overhangLength
      : topCutOffset - overhangLength;
  }
  if (
    topCutOffset < -64 ||
    topCutOffset > 64 ||
    bottomCutOffset < -64 ||
    bottomCutOffset > 64
  ) {
    return { ok: false, message: '"typeIIs" cut offsets must be integers from -64 to 64.' };
  }
  const signedDelta = bottomCutOffset - topCutOffset;
  const expectedDelta = overhangSide === "5prime" ? overhangLength : -overhangLength;
  if (signedDelta !== expectedDelta) {
    return { ok: false, message: '"typeIIs" top/bottom cut offsets must match overhang length and sticky-end side.' };
  }
  return {
    ok: true,
    typeIIs: {
      cutOffset: topCutOffset,
      topCutOffset,
      bottomCutOffset,
      overhangLength,
      overhangSide,
    },
  };
}
