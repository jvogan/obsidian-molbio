/** Local, unit-explicit arithmetic. Values retain full precision. */
export type CalcResult<T> = { ok: true; value: T } | { ok: false; error: string };
export type ConcentrationUnit = "M" | "mM" | "uM" | "nM";
export type VolumeUnit = "L" | "mL" | "uL";
export interface Quantity<U> { value: number; unit: U }
const concentrationScale = { M: 1, mM: 1e-3, uM: 1e-6, nM: 1e-9 };
const volumeScale = { L: 1, mL: 1e-3, uL: 1e-6 };
export const DSDNA_CONVENTION = "dsDNA: 660 g/mol per bp (standard average).";
export const OLIGO_CONVENTION = "Unmodified ssDNA, 5′/3′ hydroxyl ends: A 313.21, C 289.18, G 329.21, T 304.20; subtract 61.96 g/mol.";
export const DILUTION_LABELS = { c1: "C1 — stock concentration", v1: "V1 — stock volume", c2: "C2 — final concentration", v2: "V2 — final volume" };

// Amounts use their named units; scaled quantities use M or L. These bounds
// keep even the smallest/largest formula intermediates well within normal doubles.
const MIN_VALUE = 1e-12;
const MAX_VALUE = 1e12;
function positive(value: number, label: string, max = MAX_VALUE, min = MIN_VALUE, displayScale = 1): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    const limit = (n: number) => (n / displayScale).toLocaleString("en-US", { maximumSignificantDigits: 15 });
    throw new Error(`Enter ${label} from ${limit(min)} to ${limit(max)}.`);
  }
}
function length(value: number, max: number, label: string): void {
  positive(value, label, max, 1);
  if (!Number.isInteger(value)) throw new Error(`Enter a whole-number ${label}.`);
}
function scaled<U extends string>(q: Quantity<U>, scales: Record<U, number>, label: string, max: number): number {
  if (!Object.hasOwn(scales, q?.unit)) throw new Error(`Choose a supported ${label} unit.`);
  // Units differ by powers of ten. Shift the decimal exponent so, for example,
  // 1e-9 mL is exactly the 1e-12 L boundary rather than slightly above it.
  const [mantissa, exponent = "0"] = (typeof q?.value === "number" ? q.value : NaN).toString().split("e");
  const value = Number(`${mantissa}e${Number(exponent) + Math.log10(scales[q.unit])}`);
  positive(value, `${label} (${q.unit})`, max, MIN_VALUE, scales[q.unit]);
  return value;
}
function checked<T extends object>(calculate: () => T): CalcResult<T> {
  try {
    const value = calculate();
    if (Object.values(value).some(v => typeof v === "number" && (!Number.isFinite(v) || v < MIN_VALUE || v > MAX_VALUE))) {
      throw new Error(`Each result must be from ${MIN_VALUE} to ${MAX_VALUE} in its stated unit. Adjust the inputs.`);
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Check the input values." };
  }
}
/** Display only: three significant figures, decimal ties away from zero. */
export function formatCalcValue(value: number): string {
  if (!Number.isFinite(value) || value === 0) return value.toPrecision(3);
  // First retain 12 significant decimal digits to remove arithmetic noise.
  // Round the leading digits as an integer: parsing 1.515 then toPrecision(3)
  // would still round down because its binary representation is below the tie.
  const [mantissa, exponent] = Math.abs(value).toExponential(11).split("e");
  const rounded = Math.round(Number(mantissa.replace(".", "").slice(0, 4)) / 10);
  const display = Number(`${Math.sign(value) * rounded}e${Number(exponent) - 2}`);
  return Math.abs(value) >= 1e-3 && Math.abs(value) <= 1e6
    ? display.toLocaleString("en-US", { minimumSignificantDigits: 3, maximumSignificantDigits: 3 })
    : display.toExponential(2);
}

/** `volume` may be left out unless the amount is a concentration: then the result has no `concentrationNm`. */
export function calculateDsDna(input: {
  lengthBp: number; amount: number; amountUnit: "ng" | "ug" | "pmol" | "nM"; volume?: Quantity<VolumeUnit>;
}): CalcResult<{ massNg: number; amountPmol: number; concentrationNm?: number; molecularWeightGPerMol: number; convention: string }> {
  return checked(() => {
    length(input.lengthBp, 1e9, "DNA length (bp)");
    positive(input.amount, `DNA amount (${input.amountUnit})`);
    const volumeUl = input.volume || input.amountUnit === "nM" ? scaled(input.volume!, volumeScale, "sample volume", 1e6) * 1e6 : undefined;
    const molecularWeightGPerMol = input.lengthBp * 660;
    let amountPmol: number;
    switch (input.amountUnit) {
      case "ng": amountPmol = input.amount * 1000 / molecularWeightGPerMol; break;
      case "ug": amountPmol = input.amount * 1e6 / molecularWeightGPerMol; break;
      case "pmol": amountPmol = input.amount; break;
      case "nM": amountPmol = input.amount * volumeUl! / 1000; break;
      default: throw new Error("Choose ng, ug, pmol or nM for the DNA amount.");
    }
    return { massNg: amountPmol * molecularWeightGPerMol / 1000, amountPmol,
      ...(volumeUl === undefined ? {} : { concentrationNm: amountPmol * 1000 / volumeUl }), molecularWeightGPerMol, convention: DSDNA_CONVENTION };
  });
}

export type LigationUnknown = "insertNg" | "vectorNg" | "ratio";
export function calculateLigation(input: {
  solveFor: LigationUnknown; insertBp: number; vectorBp: number; insertNg?: number; vectorNg?: number; ratio?: number;
}): CalcResult<{ insertNg: number; vectorNg: number; ratio: number }> {
  return checked(() => {
    length(input.insertBp, 1e9, "insert length (bp)"); length(input.vectorBp, 1e9, "vector length (bp)");
    const keys = ["insertNg", "vectorNg", "ratio"] as const;
    if (!keys.includes(input.solveFor)) throw new Error("Choose insert mass, vector mass or molar ratio.");
    for (const key of keys) if (key !== input.solveFor) positive(input[key]!, key === "ratio" ? "molar ratio (insert : vector)" : `${key === "insertNg" ? "insert" : "vector"} mass (ng)`);
    let { insertNg = 0, vectorNg = 0, ratio = 0 } = input;
    if (input.solveFor === "insertNg") insertNg = ratio * vectorNg * input.insertBp / input.vectorBp;
    if (input.solveFor === "vectorNg") vectorNg = insertNg * input.vectorBp / (ratio * input.insertBp);
    if (input.solveFor === "ratio") ratio = insertNg * input.vectorBp / (vectorNg * input.insertBp);
    return { insertNg, vectorNg, ratio };
  });
}

export type DilutionUnknown = "c1" | "v1" | "c2" | "v2";
export interface DilutionInput {
  solveFor: DilutionUnknown;
  c1: Quantity<ConcentrationUnit>; v1: Quantity<VolumeUnit>;
  c2: Quantity<ConcentrationUnit>; v2: Quantity<VolumeUnit>;
}
/** The selected unknown's value is ignored; its unit selects the result unit. */
export function calculateDilution(input: DilutionInput): CalcResult<{ c1: number; v1: number; c2: number; v2: number; diluent: Quantity<VolumeUnit> }> {
  return checked(() => {
    const keys = ["c1", "v1", "c2", "v2"] as const;
    if (!keys.includes(input.solveFor)) throw new Error("Choose a value to calculate.");
    const values = { c1: 0, v1: 0, c2: 0, v2: 0 };
    for (const key of keys) {
      const q = input[key];
      const scales = key.startsWith("c") ? concentrationScale : volumeScale;
      if (!q || !Object.hasOwn(scales, q.unit)) throw new Error(`Choose a supported ${DILUTION_LABELS[key]} unit.`);
      if (key !== input.solveFor) values[key] = scaled(q, scales as Record<string, number>, DILUTION_LABELS[key], key.startsWith("c") ? 100 : 1e6);
    }
    const { c1, v1, c2, v2 } = values;
    switch (input.solveFor) {
      case "c1": values.c1 = c2 * v2 / v1; break;
      case "v1": values.v1 = c2 * v2 / c1; break;
      case "c2": values.c2 = c1 * v1 / v2; break;
      case "v2": values.v2 = c1 * v1 / c2; break;
    }
    if (values.c2 > values.c1 * (1 + 1e-12)) throw new Error("The final concentration exceeds the stock. Lower C2 or increase C1.");
    // Work from the full base-unit solution before converting the four fields.
    // An unchanged concentration needs zero diluent; clamp only the tolerance
    // already permitted by the concentration comparison above.
    const diluent = { value: Math.max(0, values.v2 - values.v1) / volumeScale[input.v1.unit], unit: input.v1.unit };
    for (const key of keys) {
      const scales = key.startsWith("c") ? concentrationScale : volumeScale;
      positive(values[key], `${DILUTION_LABELS[key]} (${input[key].unit})`, key.startsWith("c") ? 100 : 1e6, MIN_VALUE, (scales as Record<string, number>)[input[key].unit]);
      values[key] /= (scales as Record<string, number>)[input[key].unit];
    }
    return { ...values, diluent };
  });
}

export interface BaseComposition { a: number; c: number; g: number; t: number }
export function calculateOligo(input: {
  sequence?: string; lengthNt?: number; composition?: BaseComposition;
  amount: number; amountUnit: "nmol" | "ug"; stock: Quantity<ConcentrationUnit>;
}): CalcResult<{ lengthNt: number; molecularWeightGPerMol: number; amountNmol: number; massUg: number; stockVolumeUl: number; convention: string }> {
  return checked(() => {
    let counts = input.composition;
    let lengthNt = input.lengthNt;
    if (input.sequence !== undefined) {
      if (counts) throw new Error("Enter a sequence or base counts, not both.");
      const sequence = input.sequence.replace(/\s/g, "").toUpperCase();
      if (!sequence || /[^ACGT]/.test(sequence)) throw new Error("Enter an unmodified DNA sequence using only A, C, G and T.");
      length(sequence.length, 1e6, "oligo length (nt)");
      lengthNt ??= sequence.length;
      counts = { a: 0, c: 0, g: 0, t: 0 };
      for (const base of sequence) counts[base.toLowerCase() as keyof BaseComposition]++;
    }
    length(lengthNt!, 1e6, "oligo length (nt)");
    if (!counts) throw new Error("Enter a sequence or the A, C, G and T base counts.");
    const bases = ["a", "c", "g", "t"] as const;
    if (bases.some(base => !Number.isInteger(counts![base]) || counts![base] < 0 || counts![base] > 1e6)) {
      throw new Error("Enter whole-number base counts from 0 to 1,000,000.");
    }
    if (bases.reduce((sum, base) => sum + counts![base], 0) !== lengthNt) throw new Error("Base counts must add up to the oligo length.");
    positive(input.amount, `oligo amount (${input.amountUnit})`);
    if (input.amountUnit !== "nmol" && input.amountUnit !== "ug") throw new Error("Choose nmol or ug for the oligo amount.");
    const stockM = scaled(input.stock, concentrationScale, "target stock concentration", 100);
    const molecularWeightGPerMol = counts.a * 313.21 + counts.c * 289.18 + counts.g * 329.21 + counts.t * 304.20 - 61.96;
    const amountNmol = input.amountUnit === "nmol" ? input.amount : input.amount * 1000 / molecularWeightGPerMol;
    return { lengthNt: lengthNt!, molecularWeightGPerMol, amountNmol, massUg: amountNmol * molecularWeightGPerMol / 1000,
      stockVolumeUl: amountNmol / stockM / 1000, convention: OLIGO_CONVENTION };
  });
}
