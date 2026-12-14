export const PROSITE_AMINO_ACIDS = [
  "A",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
  "K",
  "L",
  "M",
  "N",
  "P",
  "Q",
  "R",
  "S",
  "T",
  "V",
  "W",
  "Y",
] as const;

export interface PrositePatternElement {
  raw: string;
  allowed: string[];
  min: number;
  max: number;
  wildcard: boolean;
  excluded?: string[];
}

export interface ParsedPrositePattern {
  source: string;
  elements: PrositePatternElement[];
  anchoredStart: boolean;
  anchoredEnd: boolean;
  regexBody: string;
  regexSource: string;
  minWidth: number;
  maxWidth: number;
  fixedWidth: boolean;
}

export interface PrositePatternMatch {
  start: number;
  end: number;
  match: string;
}

export type PrositePatternParseResult =
  | { ok: true; pattern: ParsedPrositePattern }
  | { ok: false; errors: string[] };

const AA_SET = new Set<string>(PROSITE_AMINO_ACIDS);
const MAX_REPEAT_WIDTH = 2048;

export function parsePrositePattern(source: string): PrositePatternParseResult {
  const errors: string[] = [];
  const normalized = normalizePrositeSource(source);
  if (!normalized) return { ok: false, errors: ["PROSITE pattern must not be empty."] };

  let body = normalized;
  let anchoredStart = false;
  let anchoredEnd = false;
  if (body.startsWith("<")) {
    anchoredStart = true;
    body = body.slice(1);
  }
  if (body.endsWith(">")) {
    anchoredEnd = true;
    body = body.slice(0, -1);
  }
  if (body.includes("<") || body.includes(">")) {
    errors.push("PROSITE anchors < and > are only supported at the pattern boundaries.");
  }

  const elements: PrositePatternElement[] = [];
  let index = 0;
  while (index < body.length) {
    if (body[index] === "-") {
      index++;
      continue;
    }
    const parsed = parsePrositeElement(body, index, errors);
    if (!parsed) break;
    elements.push(parsed.element);
    index = parsed.nextIndex;
  }

  if (elements.length === 0) errors.push("PROSITE pattern must contain at least one residue element.");
  if (errors.length > 0) return { ok: false, errors };

  const regexBody = elements.map(elementToRegex).join("");
  const regexSource = `${anchoredStart ? "^" : ""}${regexBody}${anchoredEnd ? "$" : ""}`;
  const minWidth = elements.reduce((sum, element) => sum + element.min, 0);
  const maxWidth = elements.reduce((sum, element) => sum + element.max, 0);
  return {
    ok: true,
    pattern: {
      source: normalized,
      elements,
      anchoredStart,
      anchoredEnd,
      regexBody,
      regexSource,
      minWidth,
      maxWidth,
      fixedWidth: minWidth === maxWidth,
    },
  };
}

export function prositeToRegexSource(source: string): string {
  const parsed = parsePrositePattern(source);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.pattern.regexSource;
}

export function scanPrositePattern(
  sequence: string,
  pattern: string | ParsedPrositePattern,
): PrositePatternMatch[] {
  const parsed = typeof pattern === "string" ? parsePrositePattern(pattern) : { ok: true as const, pattern };
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const source = sequence.replace(/\s+/g, "").toUpperCase();
  if (!source) return [];
  const compiled = parsed.pattern;

  if (compiled.anchoredStart || compiled.anchoredEnd) {
    const re = new RegExp(compiled.regexSource);
    const match = re.exec(source);
    if (!match) return [];
    return [{ start: match.index + 1, end: match.index + match[0].length, match: match[0] }];
  }

  const re = new RegExp(`(?=(${compiled.regexBody}))`, "g");
  const matches: PrositePatternMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const hit = match[1];
    if (hit) {
      matches.push({ start: match.index + 1, end: match.index + hit.length, match: hit });
    }
    re.lastIndex = match.index + 1;
  }
  return matches;
}

function normalizePrositeSource(source: string): string {
  let normalized = source.replace(/\s+/g, "").toUpperCase();
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1);
  return normalized;
}

function parsePrositeElement(
  source: string,
  index: number,
  errors: string[],
): { element: PrositePatternElement; nextIndex: number } | null {
  const start = index;
  const ch = source[index];
  let allowed: string[] = [];
  let excluded: string[] | undefined;
  let wildcard = false;
  let nextIndex = index + 1;

  if (ch === "[") {
    const end = source.indexOf("]", index + 1);
    if (end < 0) {
      errors.push(`Unclosed PROSITE residue set at position ${index + 1}.`);
      return null;
    }
    const residues = uniqueResidues(source.slice(index + 1, end), errors, index + 2);
    allowed = residues;
    wildcard = residues.length === PROSITE_AMINO_ACIDS.length;
    nextIndex = end + 1;
  } else if (ch === "{") {
    const end = source.indexOf("}", index + 1);
    if (end < 0) {
      errors.push(`Unclosed PROSITE excluded-residue set at position ${index + 1}.`);
      return null;
    }
    excluded = uniqueResidues(source.slice(index + 1, end), errors, index + 2);
    allowed = PROSITE_AMINO_ACIDS.filter((residue) => !excluded!.includes(residue));
    wildcard = false;
    nextIndex = end + 1;
  } else if (ch === "X") {
    allowed = [...PROSITE_AMINO_ACIDS];
    wildcard = true;
  } else if (AA_SET.has(ch)) {
    allowed = [ch];
  } else {
    errors.push(`Unsupported PROSITE residue token "${ch}" at position ${index + 1}.`);
    return null;
  }

  if (allowed.length === 0) {
    errors.push(`PROSITE element at position ${start + 1} does not allow any standard amino acid.`);
  }

  const repetition = parsePrositeRepetition(source, nextIndex, errors);
  nextIndex = repetition.nextIndex;
  const raw = source.slice(start, nextIndex);
  return {
    element: {
      raw,
      allowed,
      min: repetition.min,
      max: repetition.max,
      wildcard,
      ...(excluded ? { excluded } : {}),
    },
    nextIndex,
  };
}

function parsePrositeRepetition(
  source: string,
  index: number,
  errors: string[],
): { min: number; max: number; nextIndex: number } {
  if (source[index] !== "(") return { min: 1, max: 1, nextIndex: index };
  const end = source.indexOf(")", index + 1);
  if (end < 0) {
    errors.push(`Unclosed PROSITE repetition at position ${index + 1}.`);
    return { min: 1, max: 1, nextIndex: source.length };
  }
  const text = source.slice(index + 1, end);
  const match = /^(\d+)(?:,(\d+))?$/.exec(text);
  if (!match) {
    errors.push(`Invalid PROSITE repetition "(${text})" at position ${index + 1}.`);
    return { min: 1, max: 1, nextIndex: end + 1 };
  }
  const min = Number(match[1]);
  const max = match[2] == null ? min : Number(match[2]);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) {
    errors.push(`Invalid PROSITE repetition bounds "(${text})" at position ${index + 1}.`);
  }
  if (max > MAX_REPEAT_WIDTH) {
    errors.push(`PROSITE repetition "(${text})" exceeds the ${MAX_REPEAT_WIDTH}-residue safety bound.`);
  }
  return { min, max, nextIndex: end + 1 };
}

function uniqueResidues(raw: string, errors: string[], startPosition: number): string[] {
  if (!raw) {
    errors.push(`Empty residue set at position ${startPosition}.`);
    return [];
  }
  const residues: string[] = [];
  for (let offset = 0; offset < raw.length; offset++) {
    const residue = raw[offset];
    if (!AA_SET.has(residue)) {
      errors.push(`Unsupported amino acid "${residue}" at position ${startPosition + offset}.`);
      continue;
    }
    if (!residues.includes(residue)) residues.push(residue);
  }
  return residues;
}

function elementToRegex(element: PrositePatternElement): string {
  const classBody = element.allowed.join("");
  const atom = element.allowed.length === 1 ? element.allowed[0] : `[${classBody}]`;
  if (element.min === 1 && element.max === 1) return atom;
  return element.min === element.max ? `${atom}{${element.min}}` : `${atom}{${element.min},${element.max}}`;
}
